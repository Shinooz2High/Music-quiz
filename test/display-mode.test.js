process.env.DISABLE_AUTO_LISTEN = '1';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { io: ioClient } = require('socket.io-client');
const fs = require('node:fs');
const path = require('node:path');

const server = require('../server');
const { rooms, helpers } = server;

let baseUrl = '';

function connectClient() {
  return new Promise((resolve, reject) => {
    const client = ioClient(baseUrl, {
      transports: ['websocket'],
      forceNew: true,
    });
    client.on('connect', () => resolve(client));
    client.on('connect_error', reject);
  });
}

function emitAck(socket, event, payload) {
  return new Promise((resolve) => {
    if (payload === undefined) {
      socket.emit(event, resolve);
    } else {
      socket.emit(event, payload, resolve);
    }
  });
}

function waitForEvent(socket, event, predicate = null, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timeout waiting for event "${event}"`));
    }, timeoutMs);

    function handler(data) {
      if (!predicate || predicate(data)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(data);
      }
    }
    socket.on(event, handler);
  });
}

describe('LED Display Mode & Host/Player Real-Time Sync', () => {
  before(async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });

  it('rejects join-display for nonexistent room', async () => {
    const display = await connectClient();
    try {
      const res = await emitAck(display, 'join-display', { roomCode: 'NOPE99' });
      assert.equal(res.success, false);
      assert.ok(res.error);
    } finally {
      display.disconnect();
    }
  });

  it('supports full host + display + players + latecomers + end-game flow without leaking answers', async () => {
    const host = await connectClient();
    const display = await connectClient();
    const p1 = await connectClient();
    const p2 = await connectClient();
    let p3 = null;
    let p4 = null;
    let lateDisplay = null;

    try {
      // 1. Host creates room & adds 2 songs
      const createRes = await emitAck(host, 'create-room');
      assert.equal(createRes.success, true);
      const code = createRes.roomCode;

      host.emit('update-songs', {
        songs: [
          { id: 's1', title: 'Chờ Chút', url: '/samples/chờ chút.mp3' },
          { id: 's2', title: 'Golden Hour', url: '/samples/Golden Hour.mp3' },
        ],
      });

      // 2. Display joins in lobby — must NOT appear in room.players
      const dispJoinRes = await emitAck(display, 'join-display', { roomCode: code });
      assert.equal(dispJoinRes.success, true);
      assert.equal(dispJoinRes.roomState, 'lobby');
      assert.equal(rooms.get(code).players.size, 0);
      assert.equal(rooms.get(code).displays.size, 1);

      // 3. Players 1 & 2 join; display receives player-joined with leaderboard
      const dispP1Promise = waitForEvent(display, 'player-joined', (d) => d.joinedPlayerName === 'An');
      const p1Join = await emitAck(p1, 'join-room', { roomCode: code, playerName: 'An' });
      assert.equal(p1Join.success, true);
      const dispP1Data = await dispP1Promise;
      assert.equal(dispP1Data.players.length, 1);
      assert.equal(dispP1Data.leaderboard.length, 1);

      const p2Join = await emitAck(p2, 'join-room', { roomCode: code, playerName: 'Bình' });
      assert.equal(p2Join.success, true);

      // 4. Host starts game & Round 1
      const startRes = await emitAck(host, 'start-game', { duration: 30 });
      assert.equal(startRes.success, true);

      let playerGotHostAnswer = false;
      let displayGotHostAnswer = false;
      p1.on('host-round-answer', () => { playerGotHostAnswer = true; });
      display.on('host-round-answer', () => { displayGotHostAnswer = true; });

      const hostAnswerPromise = waitForEvent(host, 'host-round-answer');
      const dispRoundStartPromise = waitForEvent(display, 'round-start');
      const p1RoundStartPromise = waitForEvent(p1, 'round-start');

      const nextRes = await emitAck(host, 'next-round');
      assert.equal(nextRes.success, true);
      assert.equal(nextRes.correctAnswer, 'Chờ Chút');

      const hostAns = await hostAnswerPromise;
      assert.equal(hostAns.correctAnswer, 'Chờ Chút');

      const dispRoundStart = await dispRoundStartPromise;
      const p1RoundStart = await p1RoundStartPromise;
      assert.equal(dispRoundStart.round, 1);
      assert.equal(dispRoundStart.correctAnswer, undefined);
      assert.equal(p1RoundStart.correctAnswer, undefined);

      // 5. Player 1 answers wrong, Player 2 answers right
      let playerGotLiveUpdate = false;
      p1.on('live-round-update', () => { playerGotLiveUpdate = true; });

      const p1Ans = await emitAck(p1, 'submit-answer', { answer: 'Bai Sai' });
      assert.equal(p1Ans.success, true);
      assert.equal(p1Ans.correct, false);
      assert.equal(p1Ans.score, 0);

      const dispLivePromise = waitForEvent(
        display,
        'live-round-update',
        (d) => d.fastestCorrect && d.fastestCorrect.length === 1
      );
      const p2Ans = await emitAck(p2, 'submit-answer', { answer: 'cho chut' });
      assert.equal(p2Ans.success, true);
      assert.equal(p2Ans.correct, true);
      assert.equal(p2Ans.isFirst, true);
      assert.ok(p2Ans.score > 1000);

      const liveUpdate = await dispLivePromise;
      assert.equal(liveUpdate.fastestCorrect[0].name, 'Bình');
      assert.equal(liveUpdate.fastestCorrect[0].answer, undefined); // Must NOT leak answer text
      assert.equal(liveUpdate.leaderboard[0].name, 'Bình');
      assert.equal(liveUpdate.leaderboard[0].score, p2Ans.score);
      assert.equal(playerGotHostAnswer, false);
      assert.equal(displayGotHostAnswer, false);
      assert.equal(playerGotLiveUpdate, false);

      // 6. Wait for 1s auto-end? No — test latecomer BEFORE auto-end OR start Round 2 for latecomer test!
      // Wait for round-end from auto-end (all 2 players answered)
      const roundEndDisp = await waitForEvent(display, 'round-end', null, 3000);
      assert.equal(roundEndDisp.correctAnswer, 'Chờ Chút');

      // 7. Latecomer Player 3 joins during round_ended (starts from 0 points)
      p3 = await connectClient();
      const dispP3JoinPromise = waitForEvent(display, 'player-joined', (d) => d.joinedPlayerName === 'Chi');
      const p3Join = await emitAck(p3, 'join-room', { roomCode: code, playerName: 'Chi' });
      assert.equal(p3Join.success, true);
      assert.equal(p3Join.roomState, 'round_ended');
      const dispP3Join = await dispP3JoinPromise;
      const chiEntry = dispP3Join.leaderboard.find((p) => p.name === 'Chi');
      assert.ok(chiEntry);
      assert.equal(chiEntry.score, 0);

      // 8. Start Round 2, then Latecomer Player 4 joins mid-round, and lateDisplay opens mid-round!
      const round2HostAnsPromise = waitForEvent(host, 'host-round-answer');
      await emitAck(host, 'next-round');
      const r2HostAns = await round2HostAnsPromise;
      assert.equal(r2HostAns.correctAnswer, 'Golden Hour');

      p4 = await connectClient();
      const dispLiveLatePromise = waitForEvent(
        display,
        'live-round-update',
        (d) => d.totalPlayers === 4
      );
      const p4Join = await emitAck(p4, 'join-room', { roomCode: code, playerName: 'Dũng' });
      assert.equal(p4Join.success, true);
      assert.equal(p4Join.roomState, 'round_active');
      const dispLiveLate = await dispLiveLatePromise;
      assert.equal(dispLiveLate.leaderboard.length, 4);

      // Late Display joins mid-round — must NOT expose answer or audioUrl
      lateDisplay = await connectClient();
      const lateDispRes = await emitAck(lateDisplay, 'join-display', { roomCode: code });
      assert.equal(lateDispRes.success, true);
      assert.equal(lateDispRes.roomState, 'round_active');
      assert.equal(lateDispRes.syncData.round, 2);
      assert.equal(lateDispRes.syncData.audioUrl, undefined);
      assert.equal(lateDispRes.syncData.correctAnswer, undefined);
      assert.equal(lateDispRes.syncData.totalPlayers, 4);

      // Disconnecting a Display must NOT emit player-left or alter players
      let unexpectedPlayerLeft = false;
      host.on('player-left', () => { unexpectedPlayerLeft = true; });
      lateDisplay.disconnect();
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(unexpectedPlayerLeft, false);
      assert.equal(rooms.get(code).players.size, 4);

      // 9. Host clicks end-game early
      const dispGameOverPromise = waitForEvent(display, 'game-over');
      const p1GameOverPromise = waitForEvent(p1, 'game-over');
      const endGameRes = await emitAck(host, 'end-game');
      assert.equal(endGameRes.success, true);

      const dispGameOver = await dispGameOverPromise;
      const p1GameOver = await p1GameOverPromise;
      assert.equal(dispGameOver.leaderboard.length, 4);
      assert.equal(p1GameOver.leaderboard[0].name, 'Bình');

      // Player joining after game_over is rejected, Display joining still sees gameOverData
      const p5 = await connectClient();
      const p5Join = await emitAck(p5, 'join-room', { roomCode: code, playerName: 'Muộn' });
      assert.equal(p5Join.success, false);
      p5.disconnect();

      const lateOverDisp = await connectClient();
      const lateOverRes = await emitAck(lateOverDisp, 'join-display', { roomCode: code });
      assert.equal(lateOverRes.success, true);
      assert.equal(lateOverRes.roomState, 'game_over');
      assert.equal(lateOverRes.syncData.gameOverData.leaderboard.length, 4);
      lateOverDisp.disconnect();
    } finally {
      host.disconnect();
      display.disconnect();
      p1.disconnect();
      p2.disconnect();
      if (p3) p3.disconnect();
      if (p4) p4.disconnect();
      if (lateDisplay) lateDisplay.disconnect();
    }
  });

  it('serves QR code API and contains required LED Display & Host Answer UI elements', async () => {
    const res = await fetch(`${baseUrl}/api/qrcode/ABCD23`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.ok(json.qrCode.startsWith('data:image/png;base64,'));
    assert.ok(json.url.includes('/?room=ABCD23'));

    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.ok(html.includes('id="screen-display"'));
    assert.ok(html.includes('id="display-corner-qr"'));
    assert.ok(html.includes('id="btn-open-display"'));
    assert.ok(html.includes('id="host-answer-box"'));
    assert.ok(html.includes('id="btn-end-game"'));
    assert.ok(html.includes('id="btn-end-game-results"'));

    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    assert.ok(appJs.includes('if (isDisplay) return;'));
    assert.ok(appJs.includes("socket.emit('join-display'"));

    assert.equal(helpers.isAnswerCorrect('cho chut', 'Chờ Chút'), true);
    assert.equal(helpers.isAnswerCorrect('sai roi', 'Chờ Chút'), false);
  });

  it('handles null payloads, 0-player start + mid-round latecomer, player disconnect, and idempotent end-game cleanly', async () => {
    const host = await connectClient();
    const display = await connectClient();
    const latePlayer = await connectClient();

    try {
      // Null payload safety
      const nullDispRes = await emitAck(display, 'join-display', null);
      assert.equal(nullDispRes.success, false);

      const nullJoinRes = await emitAck(latePlayer, 'join-room', null);
      assert.equal(nullJoinRes.success, false);

      const nullSubmitRes = await emitAck(latePlayer, 'submit-answer', null);
      assert.equal(nullSubmitRes.success, false);

      host.emit('update-songs', null);

      // Host creates room with 1 song and starts with 0 players
      const { roomCode: code } = await emitAck(host, 'create-room');
      host.emit('update-songs', {
        songs: [{ id: 's1', title: 'Nhẹ Buông', url: '/samples/Nhẹ Buông.mp3' }],
      });
      await emitAck(display, 'join-display', { roomCode: code });

      const startRes = await emitAck(host, 'start-game', { duration: 25 });
      assert.equal(startRes.success, true);

      const nextRes = await emitAck(host, 'next-round');
      assert.equal(nextRes.success, true);
      assert.equal(nextRes.correctAnswer, 'Nhẹ Buông');

      // Latecomer joins mid-round with 0 points & answers
      const liveJoinPromise = waitForEvent(display, 'live-round-update', (d) => d.totalPlayers === 1);
      const lateJoinRes = await emitAck(latePlayer, 'join-room', { roomCode: code, playerName: 'Hà' });
      assert.equal(lateJoinRes.success, true);
      assert.equal(lateJoinRes.roomState, 'round_active');
      assert.equal(lateJoinRes.syncData.round, 1);
      await liveJoinPromise;

      const liveAnsPromise = waitForEvent(display, 'live-round-update', (d) => d.totalAnswered === 1);
      const ansRes = await emitAck(latePlayer, 'submit-answer', { answer: 'nhe buong' });
      assert.equal(ansRes.success, true);
      assert.equal(ansRes.correct, true);
      const liveAns = await liveAnsPromise;
      assert.equal(liveAns.fastestCorrect.length, 1);

      // Idempotent end-game and next-round after game_over
      const end1 = await emitAck(host, 'end-game');
      const end2 = await emitAck(host, 'end-game');
      assert.equal(end1.success, true);
      assert.equal(end2.success, true);

      const afterOver = await emitAck(host, 'next-round');
      assert.equal(afterOver.success, true);
      assert.equal(afterOver.gameOver, true);
    } finally {
      host.disconnect();
      display.disconnect();
      latePlayer.disconnect();
    }
  });
});
