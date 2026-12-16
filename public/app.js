(function () {
  'use strict';

  const Engine = window.BingoEngine;
  const SESSION_KEY = 'notebook_bingo_session_v1';
  const NAME_KEY = 'notebook_bingo_player_name_v1';

  const LINE_COLORS = [
    'rgba(239, 68, 68, 0.42)',
    'rgba(37, 99, 235, 0.40)',
    'rgba(16, 185, 129, 0.44)',
    'rgba(245, 158, 11, 0.46)',
    'rgba(147, 51, 234, 0.40)',
  ];

  // ==================== APP STATE ====================
  const state = {
    mode: null, // null | 'online' | 'passplay' | 'bots'
    view: 'home',
    soundEnabled: true,
    ws: null,
    wsConnected: false,
    reconnectTimer: null,
    pendingAction: null,
    session: null, // { code, playerId, playerToken }
    room: null, // server RoomManager view OR local synthesized room view
    networkInfo: null,
    selectedShareBaseUrl: null,
    setupMode: 'normal', // 'normal' | 'swap' | 'custom'
    swapFirstIdx: null,
    customBoard: null,
    customHistory: [],
    prevBingoCount: 0,
    prevTurnWasMine: false,
    prevPhase: null,
    pendingCall: false,
    timerInterval: null,
    // Local mode internal store
    local: null,
  };

  // ==================== DOM REFS ====================
  const $ = (id) => document.getElementById(id);

  const views = {
    home: $('view-home'),
    lobby: $('view-lobby'),
    privacy: $('view-privacy'),
    game: $('view-game'),
    finished: $('view-finished'),
  };

  // ==================== SOUND EFFECTS (Web Audio) ====================
  let audioCtx = null;
  function getAudioCtx() {
    if (!state.soundEnabled) return null;
    try {
      if (!audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) audioCtx = new Ctx();
      }
      if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume();
      }
      return audioCtx;
    } catch {
      return null;
    }
  }

  function playTone(freq, duration, type = 'sine', delay = 0, gainVal = 0.08) {
    const ctx = getAudioCtx();
    if (!ctx) return;
    try {
      const now = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(gainVal, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, now + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    } catch {
      // Ignore audio errors on restricted browsers
    }
  }

  const Sound = {
    mark() {
      playTone(520, 0.09, 'triangle', 0, 0.09);
    },
    yourTurn() {
      playTone(660, 0.12, 'sine', 0, 0.06);
    },
    lineEarned() {
      playTone(523.25, 0.14, 'triangle', 0, 0.09);
      playTone(659.25, 0.18, 'triangle', 0.1, 0.09);
    },
    win() {
      playTone(523.25, 0.14, 'triangle', 0, 0.1);
      playTone(659.25, 0.14, 'triangle', 0.11, 0.1);
      playTone(783.99, 0.14, 'triangle', 0.22, 0.1);
      playTone(1046.5, 0.35, 'triangle', 0.33, 0.12);
    },
  };

  // ==================== HELPERS ====================
  function showToast(message, kind = 'info') {
    const area = $('toast-area');
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = message;
    area.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3800);
  }

  function showView(name) {
    state.view = name;
    for (const [key, section] of Object.entries(views)) {
      section.classList.toggle('hidden', key !== name);
    }
  }

  function saveName(name) {
    if (name && name.trim()) {
      localStorage.setItem(NAME_KEY, name.trim().slice(0, 20));
    }
  }

  function getSavedName() {
    return localStorage.getItem(NAME_KEY) || '';
  }

  function saveSession(session) {
    state.session = session;
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  }

  function loadSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function clearSession() {
    state.session = null;
    sessionStorage.removeItem(SESSION_KEY);
  }

  function getSelfPlayer(room) {
    if (!room) return null;
    return room.players.find((p) => p.isSelf || p.id === room.viewerId) || null;
  }

  function updateConnectionPill() {
    const pill = $('conn-pill');
    if (state.mode !== 'online') {
      pill.classList.add('hidden');
      return;
    }
    pill.classList.remove('hidden');
    if (state.wsConnected) {
      pill.textContent = 'Connected';
      pill.classList.remove('offline');
    } else {
      pill.textContent = 'Reconnecting...';
      pill.classList.add('offline');
    }
  }

  function copyText(text, successMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => showToast(successMsg, 'success'),
        () => fallbackCopy(text, successMsg)
      );
    } else {
      fallbackCopy(text, successMsg);
    }
  }

  function fallbackCopy(text, successMsg) {
    const tmp = document.createElement('textarea');
    tmp.value = text;
    document.body.appendChild(tmp);
    tmp.select();
    try {
      document.execCommand('copy');
      showToast(successMsg, 'success');
    } catch {
      showToast('Could not copy automatically — please copy manually.', 'error');
    }
    tmp.remove();
  }

  // ==================== SVG LINE RENDERER ====================
  function drawLinesSvg(gridEl, svgEl, completedLines, strokeWidth = 10) {
    if (!gridEl || !svgEl) return;
    while (svgEl.firstChild) {
      svgEl.removeChild(svgEl.firstChild);
    }
    if (!completedLines || completedLines.length === 0) return;

    const width = gridEl.clientWidth;
    const height = gridEl.clientHeight;
    if (!width || !height) return;

    svgEl.setAttribute('viewBox', `0 0 ${width} ${height}`);

    completedLines.forEach((line, idx) => {
      const startCell = gridEl.children[line.indices[0]];
      const endCell = gridEl.children[line.indices[4]];
      if (!startCell || !endCell) return;

      let x1 = startCell.offsetLeft + startCell.offsetWidth / 2;
      let y1 = startCell.offsetTop + startCell.offsetHeight / 2;
      let x2 = endCell.offsetLeft + endCell.offsetWidth / 2;
      let y2 = endCell.offsetTop + endCell.offsetHeight / 2;

      const dx = x2 - x1;
      const dy = y2 - y1;
      const len = Math.hypot(dx, dy) || 1;
      const pad = startCell.offsetWidth * 0.24;
      x1 -= (dx / len) * pad;
      y1 -= (dy / len) * pad;
      x2 += (dx / len) * pad;
      y2 += (dy / len) * pad;

      const svgLine = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      svgLine.setAttribute('x1', x1.toFixed(1));
      svgLine.setAttribute('y1', y1.toFixed(1));
      svgLine.setAttribute('x2', x2.toFixed(1));
      svgLine.setAttribute('y2', y2.toFixed(1));
      svgLine.setAttribute('stroke', LINE_COLORS[idx % LINE_COLORS.length]);
      svgLine.setAttribute('stroke-width', String(strokeWidth));
      svgLine.setAttribute('stroke-linecap', 'round');
      svgEl.appendChild(svgLine);
    });
  }

  // ==================== NETWORK / QR INFO ====================
  async function fetchNetworkInfo() {
    try {
      const res = await fetch('/api/network-info');
      if (!res.ok) return;
      state.networkInfo = await res.json();
      if (!state.selectedShareBaseUrl) {
        state.selectedShareBaseUrl = state.networkInfo.primaryUrl || window.location.origin;
      }
      renderShareDetails();
    } catch {
      // Fallback to current origin
    }
  }

  function renderShareDetails() {
    if (state.mode !== 'online' || !state.room) return;
    const base = state.selectedShareBaseUrl || window.location.origin;
    const shareUrl = `${base}/?room=${encodeURIComponent(state.room.code)}`;

    $('share-url-input').value = shareUrl;
    $('qr-image').src = `/api/qr?text=${encodeURIComponent(shareUrl)}`;

    const netWrap = $('network-select-wrap');
    const netSelect = $('select-network-url');
    if (state.networkInfo && Array.isArray(state.networkInfo.urls) && state.networkInfo.urls.length > 1) {
      netWrap.classList.remove('hidden');
      netSelect.innerHTML = '';
      for (const item of state.networkInfo.urls) {
        const opt = document.createElement('option');
        opt.value = item.url;
        opt.textContent = item.recommended ? `${item.label} (Recommended)` : item.label;
        if (item.url === base) opt.selected = true;
        netSelect.appendChild(opt);
      }
    } else {
      netWrap.classList.add('hidden');
    }
  }

  // ==================== WEBSOCKET CLIENT (ONLINE MODE) ====================
  function connectWebSocket(onOpenAction = null) {
    if (onOpenAction) {
      state.pendingAction = onOpenAction;
    }

    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
      if (state.ws.readyState === WebSocket.OPEN && state.pendingAction) {
        const act = state.pendingAction;
        state.pendingAction = null;
        state.ws.send(JSON.stringify(act));
      }
      return;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}`);
    state.ws = ws;

    ws.addEventListener('open', () => {
      state.wsConnected = true;
      updateConnectionPill();

      if (state.pendingAction) {
        const act = state.pendingAction;
        state.pendingAction = null;
        ws.send(JSON.stringify(act));
      } else if (state.mode === 'online' && state.session) {
        ws.send(
          JSON.stringify({
            type: 'reconnect',
            code: state.session.code,
            playerId: state.session.playerId,
            playerToken: state.session.playerToken,
          })
        );
      }
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'session') {
        state.mode = 'online';
        saveSession({
          code: msg.roomCode,
          playerId: msg.playerId,
          playerToken: msg.playerToken,
        });
        updateConnectionPill();
        fetchNetworkInfo();
        applyRoomState(msg.state);
      } else if (msg.type === 'state') {
        applyRoomState(msg.state);
      } else if (msg.type === 'error') {
        state.pendingCall = false;
        showToast(msg.message, 'error');
      } else if (msg.type === 'kicked') {
        showToast(msg.message || 'You left the room.', 'error');
        exitToHome();
      } else if (msg.type === 'session_expired' || msg.type === 'left_room') {
        clearSession();
        if (msg.type === 'session_expired') {
          showToast('Previous room expired. Create or join a new room!', 'info');
          exitToHome();
        }
      }
    });

    ws.addEventListener('close', () => {
      state.wsConnected = false;
      updateConnectionPill();
      if (state.mode === 'online' && state.session) {
        clearTimeout(state.reconnectTimer);
        state.reconnectTimer = setTimeout(() => connectWebSocket(), 1800);
      }
    });
  }

  function sendWs(payload) {
    if (state.mode === 'online') {
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        state.ws.send(JSON.stringify(payload));
      } else {
        showToast('Reconnecting to server...', 'error');
      }
    } else {
      handleLocalAction(payload);
    }
  }

  // ==================== LOCAL ENGINE (PASS & PLAY + BOTS) ====================
  function startPassAndPlay(names, tieRule) {
    clearSession();
    state.mode = 'passplay';
    updateConnectionPill();

    const players = names.map((name, i) => ({
      id: `local_${i + 1}`,
      name,
      isHost: i === 0,
      isBot: false,
      connected: true,
      ready: true,
      wins: 0,
      board: Engine.createRandomBoard(),
    }));

    state.local = {
      code: 'LOCAL',
      roundNumber: 1,
      phase: 'setup_passplay',
      setupPlayerIndex: 0,
      privacyRevealed: false,
      awaitingPassClick: false,
      settings: { tieRule, showProgress: true, turnTimerSeconds: 0 },
      players,
      turnOrder: players.map((p) => p.id),
      currentTurnIndex: 0,
      calledNumbers: [],
      lastCall: null,
      winners: [],
      botTimer: null,
    };

    showPrivacyForPassPlaySetup();
  }

  function startBotGame(humanName, botCount) {
    clearSession();
    state.mode = 'bots';
    updateConnectionPill();

    const botNames = ['Chintu Bot', 'Golu Bot', 'Meera Bot'];
    const players = [
      {
        id: 'human',
        name: humanName || 'You',
        isHost: true,
        isBot: false,
        connected: true,
        ready: true,
        wins: 0,
        board: Engine.createRandomBoard(),
      },
    ];
    for (let i = 0; i < botCount; i += 1) {
      players.push({
        id: `bot_${i + 1}`,
        name: botNames[i] || `Bot ${i + 1}`,
        isHost: false,
        isBot: true,
        connected: true,
        ready: true,
        wins: 0,
        board: Engine.createRandomBoard(),
      });
    }

    state.local = {
      code: 'BOTS',
      roundNumber: 1,
      phase: 'lobby',
      settings: { tieRule: 'shared', showProgress: true, turnTimerSeconds: 0 },
      players,
      turnOrder: players.map((p) => p.id),
      currentTurnIndex: 0,
      calledNumbers: [],
      lastCall: null,
      winners: [],
      botTimer: null,
    };

    syncLocalStateView();
  }

  function buildLocalRoomView(viewerId) {
    const loc = state.local;
    const isFinished = loc.phase === 'finished';
    const currentTurnPlayerId =
      loc.phase === 'playing' ? loc.turnOrder[loc.currentTurnIndex] : null;

    return {
      code: loc.code,
      phase: loc.phase === 'setup_passplay' ? 'lobby' : loc.phase,
      roundNumber: loc.roundNumber,
      hostId: loc.players[0].id,
      viewerId,
      settings: { ...loc.settings },
      calledNumbers: loc.calledNumbers.slice(),
      lastCall: loc.lastCall,
      turnOrder: loc.turnOrder.slice(),
      currentTurnPlayerId,
      turnDeadline: null,
      winners: loc.winners.slice(),
      players: loc.players.map((p) => {
        const evalRes = Engine.evaluateBoard(p.board, loc.calledNumbers);
        const isSelf = p.id === viewerId;
        const reveal = isSelf || isFinished;
        return {
          id: p.id,
          name: p.name,
          isHost: p.isHost,
          isSelf,
          isBot: p.isBot,
          connected: true,
          ready: p.ready,
          wins: p.wins,
          board: reveal ? p.board : null,
          markedMask: reveal ? evalRes.markedMask : null,
          completedLines: reveal ? evalRes.completedLines : null,
          lineCount: evalRes.lineCount,
          bingoCount: evalRes.bingoCount,
          lettersEarned: evalRes.lettersEarned,
          hasBingo: evalRes.hasBingo,
        };
      }),
    };
  }

  function syncLocalStateView() {
    const loc = state.local;
    if (!loc) return;
    let viewerId = loc.players[0].id;
    if (state.mode === 'passplay') {
      if (loc.phase === 'setup_passplay') {
        viewerId = loc.players[loc.setupPlayerIndex].id;
      } else if (loc.phase === 'playing') {
        viewerId = loc.turnOrder[loc.currentTurnIndex];
      }
    }
    applyRoomState(buildLocalRoomView(viewerId));
  }

  function showPrivacyForPassPlaySetup() {
    const loc = state.local;
    const player = loc.players[loc.setupPlayerIndex];
    $('privacy-badge').textContent = `Board Setup (${loc.setupPlayerIndex + 1} of ${loc.players.length})`;
    $('privacy-heading').textContent = `Pass Device to ${player.name}`;
    $('privacy-subtext').textContent =
      'Only you should look at the screen while arranging your 5×5 numbers.';
    $('privacy-last-call').classList.add('hidden');
    $('btn-privacy-reveal').textContent = `I'm ${player.name} — Set Up My Board`;
    showView('privacy');
  }

  function showPrivacyForPassPlayTurn() {
    const loc = state.local;
    const playerId = loc.turnOrder[loc.currentTurnIndex];
    const player = loc.players.find((p) => p.id === playerId);
    $('privacy-badge').textContent = `Pass & Play • Round ${loc.roundNumber}`;
    $('privacy-heading').textContent = `Pass Device to ${player.name}`;
    $('privacy-subtext').textContent = 'Make sure other players are not peeking before tapping below.';
    if (loc.lastCall) {
      $('privacy-last-call').textContent = `${loc.lastCall.playerName} called ${loc.lastCall.number} (crossed out on all sheets!)`;
      $('privacy-last-call').classList.remove('hidden');
    } else {
      $('privacy-last-call').classList.add('hidden');
    }
    $('btn-privacy-reveal').textContent = `I'm ${player.name} — Show My Board`;
    showView('privacy');
  }

  function scheduleLocalBotIfNeeded() {
    const loc = state.local;
    if (!loc || loc.phase !== 'playing') return;
    clearTimeout(loc.botTimer);

    const activeId = loc.turnOrder[loc.currentTurnIndex];
    const active = loc.players.find((p) => p.id === activeId);
    if (!active || !active.isBot) return;

    loc.botTimer = setTimeout(() => {
      if (!state.local || state.local.phase !== 'playing') return;
      const currentId = state.local.turnOrder[state.local.currentTurnIndex];
      if (currentId !== active.id) return;
      const num = Engine.chooseBotNumber(active.board, state.local.calledNumbers);
      if (num !== null) {
        executeLocalCall(active.id, num);
      }
    }, 750);
  }

  function executeLocalCall(callerId, number) {
    const loc = state.local;
    if (!loc || loc.phase !== 'playing') return;
    if (loc.calledNumbers.includes(number)) return;

    const caller = loc.players.find((p) => p.id === callerId);
    loc.calledNumbers.push(number);
    loc.lastCall = {
      number,
      playerId: callerId,
      playerName: caller ? caller.name : 'Player',
      at: Date.now(),
    };

    const winners = Engine.determineWinners(loc.players, loc.calledNumbers, {
      callerId,
      tieRule: loc.settings.tieRule,
    });

    if (winners.length > 0) {
      loc.phase = 'finished';
      loc.winners = winners;
      for (const p of loc.players) {
        if (winners.includes(p.id)) p.wins += 1;
      }
      syncLocalStateView();
      return;
    }

    if (state.mode === 'passplay') {
      loc.awaitingPassClick = true;
      syncLocalStateView();
    } else {
      loc.currentTurnIndex = (loc.currentTurnIndex + 1) % loc.turnOrder.length;
      syncLocalStateView();
      scheduleLocalBotIfNeeded();
    }
  }

  function handleLocalAction(payload) {
    const loc = state.local;
    if (!loc) return;

    const activeViewerId =
      state.mode === 'passplay' && loc.phase === 'setup_passplay'
        ? loc.players[loc.setupPlayerIndex].id
        : state.mode === 'passplay' && loc.phase === 'playing'
        ? loc.turnOrder[loc.currentTurnIndex]
        : loc.players[0].id;
    const viewer = loc.players.find((p) => p.id === activeViewerId);

    switch (payload.type) {
      case 'shuffle_board':
        if (viewer) viewer.board = Engine.createRandomBoard();
        syncLocalStateView();
        break;

      case 'update_board':
        if (viewer && Engine.isValidBoard(payload.board)) {
          viewer.board = payload.board.slice();
          syncLocalStateView();
        }
        break;

      case 'update_settings':
        if (payload.settings) {
          if (payload.settings.tieRule) loc.settings.tieRule = payload.settings.tieRule;
          if (typeof payload.settings.showProgress === 'boolean') {
            loc.settings.showProgress = payload.settings.showProgress;
          }
        }
        syncLocalStateView();
        break;

      case 'start_game': {
        if (state.mode === 'passplay') {
          if (loc.setupPlayerIndex < loc.players.length - 1) {
            loc.setupPlayerIndex += 1;
            resetSetupTools();
            showPrivacyForPassPlaySetup();
            return;
          }
          // All players finished setting up
          const offset = (loc.roundNumber - 1) % loc.players.length;
          loc.turnOrder = loc.players.map(
            (_, idx) => loc.players[(idx + offset) % loc.players.length].id
          );
          loc.phase = 'playing';
          loc.currentTurnIndex = 0;
          loc.calledNumbers = [];
          loc.lastCall = null;
          loc.winners = [];
          loc.awaitingPassClick = false;
          showPrivacyForPassPlayTurn();
          return;
        }
        // Bots mode
        const offset = (loc.roundNumber - 1) % loc.players.length;
        loc.turnOrder = loc.players.map(
          (_, idx) => loc.players[(idx + offset) % loc.players.length].id
        );
        loc.phase = 'playing';
        loc.currentTurnIndex = 0;
        loc.calledNumbers = [];
        loc.lastCall = null;
        loc.winners = [];
        syncLocalStateView();
        scheduleLocalBotIfNeeded();
        break;
      }

      case 'call_number':
        if (state.mode === 'passplay' && loc.awaitingPassClick) return;
        if (loc.turnOrder[loc.currentTurnIndex] !== activeViewerId) return;
        executeLocalCall(activeViewerId, Number(payload.number));
        break;

      case 'play_again':
        clearTimeout(loc.botTimer);
        loc.roundNumber += 1;
        loc.calledNumbers = [];
        loc.lastCall = null;
        loc.winners = [];
        loc.awaitingPassClick = false;
        for (const p of loc.players) {
          p.board = Engine.createRandomBoard();
        }
        if (state.mode === 'passplay') {
          loc.phase = 'setup_passplay';
          loc.setupPlayerIndex = 0;
          resetSetupTools();
          showPrivacyForPassPlaySetup();
        } else {
          loc.phase = 'lobby';
          resetSetupTools();
          syncLocalStateView();
        }
        break;

      case 'leave_room':
        clearTimeout(loc.botTimer);
        exitToHome();
        break;
    }
  }

  // ==================== RENDERING ====================
  function resetSetupTools() {
    state.setupMode = 'normal';
    state.swapFirstIdx = null;
    state.customBoard = null;
    state.customHistory = [];
  }

  function applyRoomState(room) {
    state.pendingCall = false;
    const prevLastCall = state.room && state.room.lastCall ? state.room.lastCall.at : null;
    state.room = room;

    const self = getSelfPlayer(room);
    const currentBingoCount = self && self.bingoCount !== null ? self.bingoCount : 0;
    const isMyTurn = room.phase === 'playing' && room.currentTurnPlayerId === room.viewerId;

    // Audio cues on meaningful transitions
    if (room.phase === 'playing') {
      if (room.lastCall && room.lastCall.at !== prevLastCall) {
        Sound.mark();
      }
      if (currentBingoCount > state.prevBingoCount && currentBingoCount < 5) {
        Sound.lineEarned();
      } else if (isMyTurn && !state.prevTurnWasMine) {
        Sound.yourTurn();
      }
    } else if (room.phase === 'finished' && state.prevPhase !== 'finished') {
      Sound.win();
    }

    state.prevBingoCount = currentBingoCount;
    state.prevTurnWasMine = isMyTurn;
    state.prevPhase = room.phase;

    if (room.phase === 'lobby') {
      renderLobby(room);
      showView('lobby');
    } else if (room.phase === 'playing') {
      resetSetupTools();
      renderGame(room);
      showView('game');
    } else if (room.phase === 'finished') {
      resetSetupTools();
      renderFinished(room);
      showView('finished');
    }
  }

  function renderPlayersList(listEl, room, mode) {
    listEl.innerHTML = '';
    const orderedPlayers =
      mode === 'game' && room.turnOrder.length > 0
        ? room.turnOrder
            .map((id) => room.players.find((p) => p.id === id))
            .filter(Boolean)
        : room.players;

    for (const p of orderedPlayers) {
      const li = document.createElement('li');
      const isTurn = mode === 'game' && room.currentTurnPlayerId === p.id;
      li.className = `player-item${isTurn ? ' active-turn' : ''}`;

      const left = document.createElement('div');
      left.className = 'player-main';

      const avatar = document.createElement('div');
      avatar.className = 'player-avatar';
      avatar.textContent = (p.name || '?')[0].toUpperCase();
      left.appendChild(avatar);

      const info = document.createElement('div');
      info.className = 'player-name-wrap';

      const nameRow = document.createElement('div');
      nameRow.className = 'player-name';
      nameRow.textContent = (isTurn ? '▶ ' : '') + p.name;
      info.appendChild(nameRow);

      const tags = document.createElement('div');
      tags.className = 'player-tags';
      if (p.isSelf) {
        const t = document.createElement('span');
        t.className = 'tag tag-you';
        t.textContent = 'YOU';
        tags.appendChild(t);
      }
      if (p.isHost && state.mode === 'online') {
        const t = document.createElement('span');
        t.className = 'tag tag-host';
        t.textContent = 'HOST';
        tags.appendChild(t);
      }
      if (p.isBot) {
        const t = document.createElement('span');
        t.className = 'tag tag-bot';
        t.textContent = 'BOT';
        tags.appendChild(t);
      }
      if (!p.connected) {
        const t = document.createElement('span');
        t.className = 'tag tag-offline';
        t.textContent = 'OFFLINE';
        tags.appendChild(t);
      }
      if (mode === 'lobby' && p.ready && !p.isHost) {
        const t = document.createElement('span');
        t.className = 'tag tag-ready';
        t.textContent = 'READY ✓';
        tags.appendChild(t);
      }
      if (p.wins > 0) {
        const t = document.createElement('span');
        t.className = 'tag';
        t.textContent = `Wins: ${p.wins}`;
        tags.appendChild(t);
      }
      info.appendChild(tags);
      left.appendChild(info);
      li.appendChild(left);

      // Right side: kick button in lobby OR BINGO letters in game
      if (mode === 'lobby' && state.mode === 'online' && room.hostId === room.viewerId && !p.isSelf) {
        const kickBtn = document.createElement('button');
        kickBtn.type = 'button';
        kickBtn.className = 'btn btn-ghost btn-xs';
        kickBtn.textContent = 'Remove';
        kickBtn.addEventListener('click', () => {
          sendWs({ type: 'remove_player', targetId: p.id });
        });
        li.appendChild(kickBtn);
      } else if (mode === 'game') {
        if (p.bingoCount === null) {
          const sec = document.createElement('span');
          sec.className = 'tag';
          sec.textContent = 'Secret';
          li.appendChild(sec);
        } else {
          const mini = document.createElement('div');
          mini.className = 'mini-bingo';
          Engine.BINGO_LETTERS.forEach((letter, idx) => {
            const box = document.createElement('span');
            box.textContent = letter;
            if (idx < p.bingoCount) box.classList.add('earned');
            mini.appendChild(box);
          });
          li.appendChild(mini);
        }
      }

      listEl.appendChild(li);
    }
  }

  function renderLobby(room) {
    const self = getSelfPlayer(room);
    const isOnline = state.mode === 'online';
    const isPassPlay = state.mode === 'passplay';
    const isHost = room.hostId === room.viewerId;

    $('lobby-round-badge').textContent = `Round ${room.roundNumber}`;

    if (isOnline) {
      $('lobby-title').innerHTML = `Room <span id="lobby-room-code" class="room-code-text"></span>`;
      $('lobby-room-code').textContent = room.code;
      $('lobby-subtitle').textContent = 'Arrange your 5×5 numbers (1–25) while friends join.';
      $('btn-copy-code').classList.remove('hidden');
      $('invite-card').classList.remove('hidden');
      renderShareDetails();
    } else if (isPassPlay) {
      const idx = state.local.setupPlayerIndex + 1;
      const total = state.local.players.length;
      $('lobby-title').textContent = `${self.name}’s Secret Board (${idx} of ${total})`;
      $('lobby-subtitle').textContent = 'Arrange your numbers 1–25, then lock your board.';
      $('btn-copy-code').classList.add('hidden');
      $('invite-card').classList.add('hidden');
    } else {
      $('lobby-title').textContent = 'Solo vs Bots';
      $('lobby-subtitle').textContent = 'Shuffle or customize your 5×5 board, then tap Start Game!';
      $('btn-copy-code').classList.add('hidden');
      $('invite-card').classList.add('hidden');
    }

    $('lobby-player-count').textContent = String(room.players.length);
    renderPlayersList($('lobby-players-list'), room, 'lobby');

    // Host tools
    $('btn-add-bot').classList.toggle('hidden', !(isOnline && isHost && room.players.length < 10));
    $('host-settings-panel').classList.toggle('hidden', !(isOnline && isHost));
    if (isOnline && isHost) {
      $('lobby-select-timer').value = String(room.settings.turnTimerSeconds || 0);
      $('lobby-select-tie').value = room.settings.tieRule;
      $('lobby-check-progress').checked = room.settings.showProgress;
    }

    const readyBtn = $('btn-toggle-ready');
    const startBtn = $('btn-start-game');
    const waitNote = $('lobby-wait-note');

    if (isPassPlay) {
      readyBtn.classList.add('hidden');
      startBtn.classList.remove('hidden');
      startBtn.disabled = false;
      const isLast = state.local.setupPlayerIndex === state.local.players.length - 1;
      startBtn.textContent = isLast ? 'Lock Board & Start Game!' : 'Save Board & Next Player →';
      waitNote.textContent = '';
    } else if (!isOnline || isHost) {
      readyBtn.classList.add('hidden');
      startBtn.classList.remove('hidden');
      startBtn.textContent = 'Start Game';
      startBtn.disabled = room.players.length < 2;
      if (room.players.length < 2) {
        waitNote.textContent = 'Waiting for at least 1 friend to join (or tap + Add Bot).';
      } else {
        const unready = room.players.filter((p) => !p.isHost && !p.ready).length;
        waitNote.textContent =
          unready > 0
            ? `${unready} friend(s) still customizing — you can start whenever everyone is set.`
            : 'Everyone is ready!';
      }
    } else {
      startBtn.classList.add('hidden');
      readyBtn.classList.remove('hidden');
      readyBtn.textContent = self && self.ready ? 'Ready ✓ (Tap to Unready)' : 'Mark as Ready';
      readyBtn.className = `btn btn-lg btn-block ${self && self.ready ? 'btn-outline' : 'btn-secondary'}`;
      waitNote.textContent = 'Waiting for the host to start the game...';
    }

    renderSetupBoard(self ? self.board : []);
  }

  function renderSetupBoard(board) {
    const grid = $('setup-grid');
    grid.innerHTML = '';

    const isCustom = state.setupMode === 'custom';
    const isSwap = state.setupMode === 'swap';

    $('btn-swap-mode').classList.toggle('active-mode', isSwap);
    $('btn-custom-mode').classList.toggle('active-mode', isCustom);
    $('custom-fill-controls').classList.toggle('hidden', !isCustom);

    if (isCustom) {
      const nextNum = state.customHistory.length + 1;
      $('custom-next-num').textContent = String(Math.min(nextNum, 25));
      $('setup-mode-hint').textContent = `Tap any dashed box to write number ${nextNum}.`;
    } else if (isSwap) {
      $('setup-mode-hint').textContent =
        state.swapFirstIdx === null
          ? 'Swap mode: Tap the first number you want to move.'
          : 'Now tap the second box to swap their positions.';
    } else {
      $('setup-mode-hint').textContent =
        'Every number 1–25 appears once. Shuffle or customize your layout!';
    }

    const displayBoard = isCustom ? state.customBoard : board;

    displayBoard.forEach((val, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cell-btn clickable';
      if (val === null) {
        btn.classList.add('empty-cell');
        btn.textContent = '·';
        btn.setAttribute('aria-label', `Empty box ${idx + 1}`);
      } else {
        btn.textContent = String(val);
        btn.setAttribute('aria-label', `Number ${val}`);
      }

      if (isSwap && state.swapFirstIdx === idx) {
        btn.classList.add('swap-selected');
      }

      btn.addEventListener('click', () => handleSetupCellClick(idx, board));
      grid.appendChild(btn);
    });
  }

  function handleSetupCellClick(idx, currentBoard) {
    if (state.setupMode === 'swap') {
      if (state.swapFirstIdx === null) {
        state.swapFirstIdx = idx;
        renderSetupBoard(currentBoard);
        return;
      }
      if (state.swapFirstIdx === idx) {
        state.swapFirstIdx = null;
        renderSetupBoard(currentBoard);
        return;
      }
      const updated = currentBoard.slice();
      const tmp = updated[state.swapFirstIdx];
      updated[state.swapFirstIdx] = updated[idx];
      updated[idx] = tmp;
      state.swapFirstIdx = null;
      sendWs({ type: 'update_board', board: updated });
      return;
    }

    if (state.setupMode === 'custom') {
      if (state.customBoard[idx] !== null) return;
      const nextNum = state.customHistory.length + 1;
      state.customBoard[idx] = nextNum;
      state.customHistory.push(idx);
      Sound.mark();

      if (state.customHistory.length === 25) {
        const finishedBoard = state.customBoard.slice();
        state.setupMode = 'normal';
        state.customBoard = null;
        state.customHistory = [];
        sendWs({ type: 'update_board', board: finishedBoard });
        showToast('Custom 1–25 board saved!', 'success');
      } else {
        renderSetupBoard(currentBoard);
      }
    }
  }

  function updateTurnTimerUI() {
    clearInterval(state.timerInterval);
    const pill = $('turn-timer-pill');
    if (!state.room || state.room.phase !== 'playing' || !state.room.turnDeadline) {
      pill.classList.add('hidden');
      return;
    }

    const tick = () => {
      if (!state.room || !state.room.turnDeadline) {
        pill.classList.add('hidden');
        clearInterval(state.timerInterval);
        return;
      }
      const sec = Math.max(0, Math.ceil((state.room.turnDeadline - Date.now()) / 1000));
      pill.textContent = `${sec}s`;
      pill.classList.toggle('urgent', sec <= 5);
      pill.classList.remove('hidden');
    };

    tick();
    state.timerInterval = setInterval(tick, 300);
  }

  function renderGame(room) {
    const self = getSelfPlayer(room);
    const currentPlayer = room.players.find((p) => p.id === room.currentTurnPlayerId);
    const awaitingPass = state.mode === 'passplay' && state.local && state.local.awaitingPassClick;
    const isMyTurn = !awaitingPass && room.currentTurnPlayerId === room.viewerId;
    const isHost = room.hostId === room.viewerId;

    const banner = $('turn-banner');
    banner.classList.toggle('your-turn', isMyTurn);

    if (awaitingPass) {
      $('turn-status-text').textContent = `Number ${room.lastCall.number} crossed out! Tap below to pass device.`;
    } else if (isMyTurn) {
      $('turn-status-text').textContent =
        state.mode === 'passplay'
          ? `${self.name}’s Turn! Tap a number on your board`
          : 'YOUR TURN! Tap any open number to call it';
    } else {
      $('turn-status-text').textContent = `Waiting for ${currentPlayer ? currentPlayer.name : 'player'} to call...`;
    }

    $('btn-skip-turn').classList.toggle(
      'hidden',
      !(state.mode === 'online' && isHost && !isMyTurn)
    );
    updateTurnTimerUI();

    // Pass & Play footer
    const passFooter = $('passplay-turn-footer');
    if (awaitingPass) {
      const nextIdx = (state.local.currentTurnIndex + 1) % state.local.turnOrder.length;
      const nextId = state.local.turnOrder[nextIdx];
      const nextPlayer = state.local.players.find((p) => p.id === nextId);
      $('btn-passplay-next').textContent = `Hide Board & Pass to ${nextPlayer ? nextPlayer.name : 'Next Player'} →`;
      passFooter.classList.remove('hidden');
    } else {
      passFooter.classList.add('hidden');
    }

    // Last call & counter
    if (room.lastCall) {
      const timeoutTag = room.lastCall.timedOut ? ' (auto)' : '';
      $('last-call-display').textContent = `${room.lastCall.playerName} called ${room.lastCall.number}${timeoutTag}`;
    } else {
      $('last-call-display').textContent = 'First turn — pick any number from 1 to 25!';
    }
    $('called-count-text').textContent = `${room.calledNumbers.length} / 25`;

    // B-I-N-G-O letters
    const letterNodes = $('game-bingo-letters').querySelectorAll('.bingo-letter');
    const earned = self && self.bingoCount ? self.bingoCount : 0;
    letterNodes.forEach((node, idx) => {
      node.classList.toggle('earned', idx < earned);
    });
    const totalLines = self && self.lineCount !== null ? self.lineCount : 0;
    $('line-progress-caption').textContent = `Your progress: ${totalLines} / 5 lines completed`;

    // 5x5 Board
    const grid = $('game-grid');
    grid.innerHTML = '';
    const lastCalledNum = room.lastCall ? room.lastCall.number : null;

    if (self && Array.isArray(self.board)) {
      self.board.forEach((num, idx) => {
        const isMarked = self.markedMask[idx];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cell-btn';
        btn.textContent = String(num);
        btn.setAttribute('aria-label', `Number ${num}${isMarked ? ', crossed out' : ''}`);

        if (isMarked) {
          btn.classList.add('marked');
          btn.disabled = true;
          if (num === lastCalledNum) {
            btn.classList.add('last-called');
          }
        } else if (isMyTurn) {
          btn.classList.add('clickable');
          btn.addEventListener('click', () => {
            if (state.pendingCall) return;
            state.pendingCall = true;
            sendWs({ type: 'call_number', number: num });
          });
        } else {
          btn.classList.add('locked-turn');
          btn.disabled = true;
        }
        grid.appendChild(btn);
      });
    }

    requestAnimationFrame(() => {
      drawLinesSvg(grid, $('game-lines-svg'), self ? self.completedLines : [], 11);
    });

    // Called numbers history
    const strip = $('called-history-strip');
    strip.innerHTML = '';
    if (room.calledNumbers.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'muted small';
      empty.textContent = 'None yet';
      strip.appendChild(empty);
    } else {
      room.calledNumbers
        .slice()
        .reverse()
        .forEach((num, i) => {
          const chip = document.createElement('span');
          chip.className = `history-chip${i === 0 ? ' latest' : ''}`;
          chip.textContent = String(num);
          strip.appendChild(chip);
        });
    }

    // Sidebar players
    $('game-mode-badge').textContent = `Round ${room.roundNumber}`;
    renderPlayersList($('game-players-list'), room, 'game');
  }

  function renderFinished(room) {
    clearInterval(state.timerInterval);
    const winners = room.players.filter((p) => room.winners.includes(p.id));
    const namesText = winners.map((w) => w.name).join(' & ');

    if (winners.length > 1) {
      $('winner-headline').textContent = `Co-Winners: ${namesText}!`;
    } else if (winners.length === 1) {
      $('winner-headline').textContent = `${namesText} Wins!`;
    } else {
      $('winner-headline').textContent = 'Round Complete!';
    }

    const lastCallText = room.lastCall
      ? `Winning number: ${room.lastCall.number} (called by ${room.lastCall.playerName}) • ${room.calledNumbers.length} numbers called total`
      : '';
    $('winner-subtext').textContent = lastCallText;

    const canRestart = state.mode !== 'online' || room.hostId === room.viewerId;
    $('btn-play-again').classList.toggle('hidden', !canRestart);
    $('winner-wait-host').classList.toggle('hidden', canRestart);

    const container = $('final-boards-grid');
    container.innerHTML = '';

    for (const p of room.players) {
      const isWinner = room.winners.includes(p.id);
      const card = document.createElement('div');
      card.className = `final-board-card${isWinner ? ' is-winner' : ''}`;

      const head = document.createElement('div');
      head.className = 'final-board-head';

      const nameEl = document.createElement('strong');
      nameEl.textContent = `${p.name}${p.isSelf && state.mode === 'online' ? ' (You)' : ''}`;
      head.appendChild(nameEl);

      const badge = document.createElement('span');
      badge.className = `tag ${isWinner ? 'tag-host' : ''}`;
      badge.textContent = isWinner ? `WINNER (${p.lineCount} lines)` : `${p.lineCount} / 5 lines`;
      head.appendChild(badge);
      card.appendChild(head);

      const stage = document.createElement('div');
      stage.className = 'mini-board-stage';

      const miniGrid = document.createElement('div');
      miniGrid.className = 'mini-grid';

      if (Array.isArray(p.board)) {
        p.board.forEach((num, idx) => {
          const cell = document.createElement('div');
          cell.className = `mini-cell${p.markedMask && p.markedMask[idx] ? ' marked' : ''}`;
          cell.textContent = String(num);
          miniGrid.appendChild(cell);
        });
      }

      const miniSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      miniSvg.setAttribute('class', 'lines-overlay');

      stage.appendChild(miniGrid);
      stage.appendChild(miniSvg);
      card.appendChild(stage);
      container.appendChild(card);

      requestAnimationFrame(() => {
        drawLinesSvg(miniGrid, miniSvg, p.completedLines || [], 6);
      });
    }
  }

  function exitToHome() {
    clearInterval(state.timerInterval);
    clearTimeout(state.reconnectTimer);
    if (state.local) {
      clearTimeout(state.local.botTimer);
      state.local = null;
    }
    if (state.ws) {
      const oldWs = state.ws;
      state.ws = null;
      oldWs.close();
    }
    clearSession();
    state.mode = null;
    state.room = null;
    state.wsConnected = false;
    state.prevBingoCount = 0;
    state.prevTurnWasMine = false;
    state.prevPhase = null;
    resetSetupTools();
    updateConnectionPill();
    showView('home');
  }

  // ==================== PASS & PLAY HOME INPUTS ====================
  let passPlayNames = ['Player 1', 'Player 2'];

  function renderPassPlayInputs() {
    const container = $('passplay-players-list');
    container.innerHTML = '';
    passPlayNames.forEach((name, idx) => {
      const wrap = document.createElement('div');
      wrap.className = 'chip-input-item';

      const input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 18;
      input.value = name;
      input.placeholder = `Player ${idx + 1}`;
      input.addEventListener('input', (e) => {
        passPlayNames[idx] = e.target.value;
      });
      wrap.appendChild(input);

      if (passPlayNames.length > 2) {
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'chip-remove';
        rm.textContent = '×';
        rm.title = 'Remove player';
        rm.addEventListener('click', () => {
          passPlayNames.splice(idx, 1);
          renderPassPlayInputs();
        });
        wrap.appendChild(rm);
      }

      container.appendChild(wrap);
    });
    $('btn-add-passplay-player').disabled = passPlayNames.length >= 6;
  }

  // ==================== EVENT BINDINGS ====================
  function init() {
    const saved = getSavedName();
    if (saved) {
      $('input-create-name').value = saved;
      $('input-join-name').value = saved;
      $('input-bot-name').value = saved;
    }

    renderPassPlayInputs();

    // Check QR invite URL param (?room=ABCD)
    const params = new URLSearchParams(window.location.search);
    const inviteCode = (params.get('room') || '').trim().toUpperCase();
    if (/^[A-Z0-9]{4}$/.test(inviteCode)) {
      switchHomeTab('join');
      $('input-join-code').value = inviteCode;
      $('qr-invite-banner').classList.remove('hidden');
      $('input-join-name').focus();
    } else {
      // Restore active online session if user refreshed mid-game
      const prevSession = loadSession();
      if (prevSession && prevSession.code && prevSession.playerToken) {
        state.mode = 'online';
        state.session = prevSession;
        connectWebSocket({
          type: 'reconnect',
          code: prevSession.code,
          playerId: prevSession.playerId,
          playerToken: prevSession.playerToken,
        });
      }
    }

    // Tabs
    function switchHomeTab(tab) {
      const isCreate = tab === 'create';
      $('tab-create').classList.toggle('active', isCreate);
      $('tab-join').classList.toggle('active', !isCreate);
      $('tab-create').setAttribute('aria-selected', String(isCreate));
      $('tab-join').setAttribute('aria-selected', String(!isCreate));
      $('form-create-room').classList.toggle('hidden', !isCreate);
      $('form-join-room').classList.toggle('hidden', isCreate);
    }

    $('tab-create').addEventListener('click', () => switchHomeTab('create'));
    $('tab-join').addEventListener('click', () => switchHomeTab('join'));

    // Create Room
    $('form-create-room').addEventListener('submit', (e) => {
      e.preventDefault();
      const hostName = $('input-create-name').value.trim();
      if (!hostName) return;
      saveName(hostName);
      state.mode = 'online';
      connectWebSocket({
        type: 'create_room',
        hostName,
        settings: {
          turnTimerSeconds: Number($('select-create-timer').value),
          tieRule: $('select-create-tie').value,
          showProgress: $('check-create-progress').checked,
        },
      });
    });

    // Join Room
    $('form-join-room').addEventListener('submit', (e) => {
      e.preventDefault();
      const playerName = $('input-join-name').value.trim();
      const code = $('input-join-code').value.trim().toUpperCase();
      if (!playerName || code.length !== 4) {
        showToast('Enter your name and the 4-letter room code.', 'error');
        return;
      }
      saveName(playerName);
      state.mode = 'online';
      connectWebSocket({
        type: 'join_room',
        code,
        playerName,
      });
    });

    // Pass & Play
    $('btn-add-passplay-player').addEventListener('click', () => {
      if (passPlayNames.length < 6) {
        passPlayNames.push(`Player ${passPlayNames.length + 1}`);
        renderPassPlayInputs();
      }
    });

    $('btn-start-passplay').addEventListener('click', () => {
      const cleaned = passPlayNames.map((n, i) => n.trim() || `Player ${i + 1}`);
      startPassAndPlay(cleaned, $('select-passplay-tie').value);
    });

    // Solo vs Bots
    $('btn-start-bots').addEventListener('click', () => {
      const name = $('input-bot-name').value.trim() || 'You';
      saveName(name);
      startBotGame(name, Number($('select-bot-count').value));
    });

    // Privacy Curtain Reveal
    $('btn-privacy-reveal').addEventListener('click', () => {
      const loc = state.local;
      if (!loc) return;
      if (loc.phase === 'setup_passplay') {
        syncLocalStateView();
      } else if (loc.phase === 'playing') {
        syncLocalStateView();
      }
    });

    // Pass & Play next player button
    $('btn-passplay-next').addEventListener('click', () => {
      const loc = state.local;
      if (!loc || loc.phase !== 'playing') return;
      loc.awaitingPassClick = false;
      loc.currentTurnIndex = (loc.currentTurnIndex + 1) % loc.turnOrder.length;
      showPrivacyForPassPlayTurn();
    });

    // Lobby controls
    $('btn-copy-code').addEventListener('click', () => {
      if (state.room) copyText(state.room.code, `Copied code ${state.room.code}!`);
    });

    $('btn-copy-link').addEventListener('click', () => {
      copyText($('share-url-input').value, 'Invite link copied!');
    });

    $('select-network-url').addEventListener('change', (e) => {
      state.selectedShareBaseUrl = e.target.value;
      renderShareDetails();
    });

    $('btn-add-bot').addEventListener('click', () => sendWs({ type: 'add_bot' }));

    $('lobby-select-timer').addEventListener('change', (e) => {
      sendWs({ type: 'update_settings', settings: { turnTimerSeconds: Number(e.target.value) } });
    });
    $('lobby-select-tie').addEventListener('change', (e) => {
      sendWs({ type: 'update_settings', settings: { tieRule: e.target.value } });
    });
    $('lobby-check-progress').addEventListener('change', (e) => {
      sendWs({ type: 'update_settings', settings: { showProgress: e.target.checked } });
    });

    $('btn-toggle-ready').addEventListener('click', () => {
      const self = getSelfPlayer(state.room);
      sendWs({ type: 'set_ready', ready: !(self && self.ready) });
    });

    $('btn-start-game').addEventListener('click', () => sendWs({ type: 'start_game' }));

    // Board Setup toolbar
    $('btn-shuffle-board').addEventListener('click', () => {
      resetSetupTools();
      sendWs({ type: 'shuffle_board' });
    });

    $('btn-swap-mode').addEventListener('click', () => {
      if (state.setupMode === 'swap') {
        resetSetupTools();
      } else {
        resetSetupTools();
        state.setupMode = 'swap';
      }
      const self = getSelfPlayer(state.room);
      if (self) renderSetupBoard(self.board);
    });

    $('btn-custom-mode').addEventListener('click', () => {
      if (state.setupMode === 'custom') {
        resetSetupTools();
      } else {
        resetSetupTools();
        state.setupMode = 'custom';
        state.customBoard = Array(25).fill(null);
        state.customHistory = [];
      }
      const self = getSelfPlayer(state.room);
      if (self) renderSetupBoard(self.board);
    });

    $('btn-custom-undo').addEventListener('click', () => {
      if (state.setupMode !== 'custom' || state.customHistory.length === 0) return;
      const lastIdx = state.customHistory.pop();
      state.customBoard[lastIdx] = null;
      const self = getSelfPlayer(state.room);
      if (self) renderSetupBoard(self.board);
    });

    $('btn-custom-autofill').addEventListener('click', () => {
      if (state.setupMode !== 'custom') return;
      const used = new Set(state.customBoard.filter((v) => v !== null));
      const remaining = [];
      for (let n = 1; n <= 25; n += 1) {
        if (!used.has(n)) remaining.push(n);
      }
      for (let i = remaining.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [remaining[i], remaining[j]] = [remaining[j], remaining[i]];
      }
      const filled = state.customBoard.slice();
      let rIdx = 0;
      for (let i = 0; i < 25; i += 1) {
        if (filled[i] === null) {
          filled[i] = remaining[rIdx];
          rIdx += 1;
        }
      }
      resetSetupTools();
      sendWs({ type: 'update_board', board: filled });
      showToast('Remaining numbers filled randomly!', 'success');
    });

    $('btn-custom-cancel').addEventListener('click', () => {
      resetSetupTools();
      const self = getSelfPlayer(state.room);
      if (self) renderSetupBoard(self.board);
    });

    // Leave / Home / Skip / Play Again
    const handleLeave = () => {
      if (state.mode === 'online' && state.wsConnected) {
        sendWs({ type: 'leave_room' });
      }
      exitToHome();
    };

    $('btn-leave-room').addEventListener('click', handleLeave);
    $('btn-game-leave').addEventListener('click', handleLeave);
    $('btn-finished-home').addEventListener('click', handleLeave);
    $('btn-brand-home').addEventListener('click', () => {
      if (state.view === 'home') return;
      if (state.room && state.room.phase === 'playing') {
        if (!window.confirm('Leave the current Bingo game and return Home?')) return;
      }
      handleLeave();
    });

    $('btn-skip-turn').addEventListener('click', () => {
      sendWs({ type: 'skip_turn' });
    });

    $('btn-play-again').addEventListener('click', () => {
      sendWs({ type: 'play_again' });
    });

    // Sound & How-To Modal
    $('btn-sound').addEventListener('click', () => {
      state.soundEnabled = !state.soundEnabled;
      $('btn-sound').textContent = state.soundEnabled ? 'Sound: On' : 'Sound: Off';
      $('btn-sound').setAttribute('aria-pressed', String(state.soundEnabled));
    });

    const toggleHowTo = (open) => {
      $('modal-howto').classList.toggle('hidden', !open);
    };
    $('btn-howto').addEventListener('click', () => toggleHowTo(true));
    $('btn-close-howto').addEventListener('click', () => toggleHowTo(false));
    $('modal-howto').addEventListener('click', (e) => {
      if (e.target && e.target.dataset && e.target.dataset.closeModal === 'true') {
        toggleHowTo(false);
      }
    });

    // Keep SVG lines crisp on viewport resize
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        if (state.view === 'game' && state.room) {
          const self = getSelfPlayer(state.room);
          drawLinesSvg($('game-grid'), $('game-lines-svg'), self ? self.completedLines : [], 11);
        } else if (state.view === 'finished' && state.room) {
          renderFinished(state.room);
        }
      });
      ro.observe($('game-grid'));
    }
  }

  init();
})();
