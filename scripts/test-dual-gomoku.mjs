import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !path.extname(specifier)) {
      const parentDir = context.parentURL ? path.dirname(fileURLToPath(context.parentURL)) : repoRoot;
      const tsCandidate = path.resolve(parentDir, `${specifier}.ts`);
      if (fs.existsSync(tsCandidate)) {
        return { shortCircuit: true, url: pathToFileURL(tsCandidate).href };
      }
    }
    return nextResolve(specifier, context);
  },
});

const { __gomokuTestHelpers: G } = await import('../src/visit/demos/dualGomokuDemo.ts');

function readRepo(relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
}

test('dualGomokuDemo: detects horizontal, vertical, and both diagonal 5-in-a-row wins', () => {
  // Horizontal
  let b = G.createBoard();
  for (let c = 3; c < 8; c++) b[7][c] = G.BLACK;
  let win = G.checkWinAt(b, 7, 5, false);
  assert.equal(win?.winner, G.BLACK);
  assert.equal(win?.line.length, 5);

  // Vertical on board edge
  b = G.createBoard();
  for (let r = 10; r < 15; r++) b[r][14] = G.WHITE;
  win = G.checkWinAt(b, 14, 14, false);
  assert.equal(win?.winner, G.WHITE);

  // Diagonal \
  b = G.createBoard();
  for (let k = 0; k < 5; k++) b[2 + k][2 + k] = G.BLACK;
  win = G.checkWinAt(b, 4, 4, false);
  assert.equal(win?.winner, G.BLACK);

  // Diagonal /
  b = G.createBoard();
  for (let k = 0; k < 5; k++) b[10 - k][4 + k] = G.WHITE;
  win = G.checkWinAt(b, 8, 6, false);
  assert.equal(win?.winner, G.WHITE);
});

test('dualGomokuDemo: enforces Renju forbidden moves (overline, double-four, double-three) and exact-5 override', () => {
  // Overline (6 in a row)
  let b = G.createBoard();
  for (const c of [3, 4, 5, 7, 8]) b[7][c] = G.BLACK;
  assert.equal(G.checkRenjuForbidden(b, 7, 6), '长连禁手');
  b[7][6] = G.BLACK;
  assert.equal(G.checkWinAt(b, 7, 6, true), null);

  // Double-three
  b = G.createBoard();
  b[7][5] = G.BLACK;
  b[7][6] = G.BLACK;
  b[5][7] = G.BLACK;
  b[6][7] = G.BLACK;
  assert.equal(G.checkRenjuForbidden(b, 7, 7), '三三禁手');

  // Double-four
  b = G.createBoard();
  b[7][4] = G.WHITE;
  b[7][5] = G.BLACK;
  b[7][6] = G.BLACK;
  b[7][8] = G.BLACK;
  b[4][7] = G.WHITE;
  b[5][7] = G.BLACK;
  b[6][7] = G.BLACK;
  b[8][7] = G.BLACK;
  assert.equal(G.checkRenjuForbidden(b, 7, 7), '四四禁手');

  // Exact 5 overrides double-three
  b = G.createBoard();
  b[7][3] = G.BLACK;
  b[7][4] = G.BLACK;
  b[7][5] = G.BLACK;
  b[7][6] = G.BLACK;
  b[5][7] = G.BLACK;
  b[6][7] = G.BLACK;
  assert.equal(G.checkRenjuForbidden(b, 7, 7), null);
});

test('dualGomokuDemo: demo AI takes immediate winning move and blocks opponent 4-in-a-row', () => {
  let b = G.createBoard();
  for (let c = 4; c < 8; c++) b[7][c] = G.WHITE;
  b[7][3] = G.BLACK;
  assert.deepEqual(G.chooseDemoAiMove(b, G.WHITE, false), { r: 7, c: 8 });

  b = G.createBoard();
  for (let r = 3; r < 7; r++) b[r][5] = G.BLACK;
  b[2][5] = G.WHITE;
  assert.deepEqual(G.chooseDemoAiMove(b, G.WHITE, false), { r: 7, c: 5 });
});

test('dualGomokuDemo: sanitizes remote state moves and maps only preset emotes', () => {
  const valid = [
    { r: 7, c: 7, color: 1 },
    { r: 7, c: 8, color: 2 },
  ];
  assert.deepEqual(G.sanitizeStateMoves(valid), [
    { r: 7, c: 7, color: G.BLACK },
    { r: 7, c: 8, color: G.WHITE },
  ]);
  assert.equal(G.sanitizeStateMoves([{ r: 7, c: 7 }, { r: 7, c: 7 }]), null, 'duplicate cells rejected');
  assert.equal(G.sanitizeStateMoves([{ r: 7.5, c: 7 }]), null, 'non-integer row rejected');
  assert.equal(G.sanitizeStateMoves([{ r: 15, c: 0 }]), null, 'out-of-range row rejected');
  assert.equal(G.sanitizeStateMoves(new Array(226).fill({ r: 0, c: 0 })), null, 'more than 225 moves rejected');
  assert.equal(G.getQuickEmoteById('nice')?.text, '✨ 哇，这步棋下得真妙！');
  assert.equal(G.getQuickEmoteById('remote-free-text'), null, 'unknown emote ids rejected');
});

test('dualGomokuDemo: wiring & lazy-load architecture guards across main, visit, overlay, and HTML', () => {
  const visitTypes = readRepo('src/visit/visitTypes.ts');
  const overlay = readRepo('src/visit/coopTransitionOverlay.ts');
  const desktopVisit = readRepo('src/visit/desktopVisit.ts');
  const mainTs = readRepo('src/main.ts');
  const indexHtml = readRepo('index.html');
  const guestHtml = readRepo('visit-guest.html');
  const guestTs = readRepo('src/visit/guestWindowMain.ts');
  const gomokuTs = readRepo('src/visit/demos/dualGomokuDemo.ts');

  assert.match(visitTypes, /export type VisitCoopGameId\s*=\s*['"]fishing['"]\s*\|\s*['"]cafe['"]\s*\|\s*['"]gomoku['"]/);
  assert.match(overlay, /export type CoopTransitionGame\s*=.*'gomoku'/);
  assert.match(desktopVisit, /t\.startsWith\('v_gomoku_'\)/);
  assert.match(desktopVisit, /v_gomoku_exit/);
  assert.match(mainTs, /import\('\.\/visit\/demos\/dualGomokuDemo'\)/);
  assert.doesNotMatch(mainTs, /^import\s+.*dualGomokuDemo/m, 'dualGomokuDemo must stay lazy-loaded');
  assert.match(mainTs, /id:\s*'dual-gomoku'/);
  assert.match(indexHtml, /id="btn-game-gomoku"/);
  assert.match(guestHtml, /id="vg-game-gomoku"/);
  assert.match(guestTs, /vg-game-gomoku/);

  // Safari <15.4 & WebKitGTK compatibility check
  assert.doesNotMatch(gomokuTs, /\bObject\.hasOwn\b|\bstructuredClone\b|\.replaceAll\(/);
  assert.match(gomokuTs, /channels\.every\(\(channel\) => channel >= 0 && channel <= 255\)/);
  assert.match(gomokuTs, /getQuickEmoteById\(msg\.id\)/);
  assert.match(gomokuTs, /sanitizeStateMoves\(msg\.moves\)/);
  assert.match(gomokuTs, /raw\.length > BOARD_SIZE \* BOARD_SIZE/);
});
