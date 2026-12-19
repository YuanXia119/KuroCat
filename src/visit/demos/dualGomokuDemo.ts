/**
 * Native Real-Time Dual-Cat Desktop Co-op Gomoku (`⚫ 双猫五子棋`)
 * Implements `CoopDemoModule` (same native architecture as Dual Fishing & Dual Cat Café).
 * - Lightweight custom-skin cat SVG avatars (zero extra WebGL context overhead, instant mount)
 * - Real-time WebSocket relay protocol (`v_gomoku_*`) with live peer hover preview,
 *   consent-based undo/rematch (deadlock-free), Renju forbidden-move toggle, quick cat bubbles,
 *   and solo AI fallback when launched in Visit Demo mode.
 */

import type { CatSkinConfig } from '../../catSkins';
import type { VisitCatAppearance } from '../visitTypes';
import {
  resolveDemoCatSkin,
  type CoopDemoModule,
  type CoopDemoMountContext,
  type CoopDesktopMountConfig,
} from './coopDemoTypes';

const BOARD_SIZE = 15;
const EMPTY = 0;
const BLACK = 1;
const WHITE = 2;
type StoneColor = 1 | 2;
type AvatarMood = 'normal' | 'happy' | 'surprised' | 'think';

interface MoveRec {
  r: number;
  c: number;
  color: StoneColor;
}

interface WinResult {
  winner: StoneColor;
  line: Array<{ r: number; c: number }>;
}

const DIRS: ReadonlyArray<readonly [number, number]> = [
  [0, 1],
  [1, 0],
  [1, 1],
  [1, -1],
];

const COL_LETTERS = 'ABCDEFGHIJKLMNO';
const STAR_POINTS: ReadonlyArray<readonly [number, number]> = [
  [3, 3],
  [3, 11],
  [7, 7],
  [11, 3],
  [11, 11],
];

const STYLE_ID = 'kc-dual-gomoku-style';

const QUICK_EMOTES: ReadonlyArray<{ id: string; label: string; text: string; mood: AvatarMood }> = [
  { id: 'hi', label: '👋 请多指教', text: '👋 请多指教喵~', mood: 'happy' },
  { id: 'think', label: '🤔 让我想想', text: '🤔 这手有点东西，让我想想…', mood: 'think' },
  { id: 'nice', label: '✨ 好棋！', text: '✨ 哇，这步棋下得真妙！', mood: 'surprised' },
  { id: 'gg', label: '🐾 承让啦', text: '🐾 嘿嘿，承让承让~', mood: 'happy' },
];

function getQuickEmoteById(id: unknown): (typeof QUICK_EMOTES)[number] | null {
  if (typeof id !== 'string') return null;
  return QUICK_EMOTES.find((emote) => emote.id === id) ?? null;
}

// =============================================================================
// 1. PURE GOMOKU ENGINE + RENJU CHECKER + DEMO AI FALLBACK
// =============================================================================

function inBounds(r: number, c: number): boolean {
  return r >= 0 && r < BOARD_SIZE && c >= 0 && c < BOARD_SIZE;
}

function oppOf(c: StoneColor): StoneColor {
  return c === BLACK ? WHITE : BLACK;
}

function createBoard(): Uint8Array[] {
  const b: Uint8Array[] = new Array(BOARD_SIZE);
  for (let r = 0; r < BOARD_SIZE; r++) b[r] = new Uint8Array(BOARD_SIZE);
  return b;
}

function buildBoardFromMoves(moves: readonly MoveRec[]): Uint8Array[] {
  const b = createBoard();
  for (const m of moves) {
    if (inBounds(m.r, m.c)) b[m.r][m.c] = m.color;
  }
  return b;
}

function sanitizeStateMoves(raw: unknown): MoveRec[] | null {
  if (!Array.isArray(raw) || raw.length > BOARD_SIZE * BOARD_SIZE) return null;
  const occupied = new Uint8Array(BOARD_SIZE * BOARD_SIZE);
  const sanitized: MoveRec[] = [];
  for (const [index, item] of raw.entries()) {
    if (!item || typeof item !== 'object') return null;
    const value = item as Record<string, unknown>;
    if (!Number.isInteger(value.r) || !Number.isInteger(value.c)) return null;
    const r = Number(value.r);
    const c = Number(value.c);
    if (!inBounds(r, c)) return null;
    const cell = r * BOARD_SIZE + c;
    if (occupied[cell]) return null;
    occupied[cell] = 1;
    sanitized.push({ r, c, color: (index % 2 === 0 ? BLACK : WHITE) as StoneColor });
  }
  return sanitized;
}

function formatCoord(r: number, c: number): string {
  return inBounds(r, c) ? `${COL_LETTERS[c]}${BOARD_SIZE - r}` : '--';
}

function getLineAt(
  board: Uint8Array[],
  r: number,
  c: number,
  dr: number,
  dc: number,
  color: StoneColor,
): Array<{ r: number; c: number }> {
  const cells: Array<{ r: number; c: number }> = [{ r, c }];
  let nr = r + dr;
  let nc = c + dc;
  while (inBounds(nr, nc) && board[nr][nc] === color) {
    cells.push({ r: nr, c: nc });
    nr += dr;
    nc += dc;
  }
  nr = r - dr;
  nc = c - dc;
  while (inBounds(nr, nc) && board[nr][nc] === color) {
    cells.unshift({ r: nr, c: nc });
    nr -= dr;
    nc -= dc;
  }
  return cells;
}

function checkWinAt(board: Uint8Array[], r: number, c: number, renjuStrict: boolean): WinResult | null {
  if (!inBounds(r, c)) return null;
  const color = board[r][c] as 0 | StoneColor;
  if (color !== BLACK && color !== WHITE) return null;
  for (const [dr, dc] of DIRS) {
    const line = getLineAt(board, r, c, dr, dc, color);
    if (renjuStrict && color === BLACK) {
      if (line.length === 5) return { winner: color, line };
    } else if (line.length >= 5) {
      return { winner: color, line };
    }
  }
  return null;
}

function extractLineStr(
  board: Uint8Array[],
  r: number,
  c: number,
  dr: number,
  dc: number,
  color: StoneColor,
): string {
  let out = '';
  for (let k = -5; k <= 5; k++) {
    const nr = r + dr * k;
    const nc = c + dc * k;
    if (!inBounds(nr, nc)) out += 'O';
    else if (board[nr][nc] === color) out += 'X';
    else if (board[nr][nc] === EMPTY) out += '.';
    else out += 'O';
  }
  return out;
}

type LineKind = 'overline' | 'five' | 'open_four' | 'four' | 'open_three' | 'sleep_three' | 'open_two' | 'sleep_two' | 'none';

function analyzeDir(
  board: Uint8Array[],
  r: number,
  c: number,
  dr: number,
  dc: number,
  color: StoneColor,
): LineKind {
  const s = extractLineStr(board, r, c, dr, dc, color);
  let contig = 1;
  let i = 6;
  while (i < s.length && s[i] === 'X') {
    contig++;
    i++;
  }
  let j = 4;
  while (j >= 0 && s[j] === 'X') {
    contig++;
    j--;
  }
  if (contig > 5) return 'overline';
  if (contig === 5) return 'five';

  const idxOpen4 = s.indexOf('.XXXX.');
  const open4 = idxOpen4 !== -1 && idxOpen4 <= 4 && idxOpen4 + 5 >= 6;
  let winSpots = 0;
  for (let k = -4; k <= 4; k++) {
    if (k === 0) continue;
    const p = 5 + k;
    if (s[p] !== '.') continue;
    const test = s.slice(0, p) + 'X' + s.slice(p + 1);
    let run = 1;
    let a = 6;
    while (a < test.length && test[a] === 'X') {
      run++;
      a++;
    }
    let b = 4;
    while (b >= 0 && test[b] === 'X') {
      run++;
      b--;
    }
    if (run === 5 || (color === WHITE && run >= 5)) winSpots++;
  }
  if (open4 || winSpots >= 2) return 'open_four';
  if (winSpots === 1) return 'four';

  for (let m = -3; m <= 3; m++) {
    if (m === 0) continue;
    const p2 = 5 + m;
    if (s[p2] !== '.') continue;
    const t2 = s.slice(0, p2) + 'X' + s.slice(p2 + 1);
    let idx4 = t2.indexOf('.XXXX.');
    while (idx4 !== -1) {
      if (idx4 < 5 && 5 < idx4 + 5 && idx4 < p2 && p2 < idx4 + 5) return 'open_three';
      idx4 = t2.indexOf('.XXXX.', idx4 + 1);
    }
  }

  let openEnds = 0;
  if (i < s.length && s[i] === '.') openEnds++;
  if (j >= 0 && s[j] === '.') openEnds++;
  if (contig === 3 && openEnds === 1) return 'sleep_three';
  if (contig === 2 && openEnds === 2) return 'open_two';
  if (contig === 2 && openEnds === 1) return 'sleep_two';
  return 'none';
}

function checkRenjuForbidden(board: Uint8Array[], r: number, c: number): string | null {
  if (!inBounds(r, c) || board[r][c] !== EMPTY) return null;
  board[r][c] = BLACK;
  let exactFive = false;
  let overline = false;
  let fours = 0;
  let openThrees = 0;
  for (const [dr, dc] of DIRS) {
    const kind = analyzeDir(board, r, c, dr, dc, BLACK);
    if (kind === 'five') exactFive = true;
    else if (kind === 'overline') overline = true;
    else if (kind === 'open_four' || kind === 'four') {
      const s = extractLineStr(board, r, c, dr, dc, BLACK);
      fours += s.includes('X.XXX.X') || s.includes('XX.XX.XX') ? 2 : 1;
    } else if (kind === 'open_three') {
      openThrees += 1;
    }
  }
  board[r][c] = EMPTY;
  if (exactFive) return null;
  if (overline) return '长连禁手';
  if (fours >= 2) return '四四禁手';
  if (openThrees >= 2) return '三三禁手';
  return null;
}

function detectThreat(board: Uint8Array[], r: number, c: number, color: StoneColor): string | null {
  let openFour = 0;
  let four = 0;
  let openThree = 0;
  for (const [dr, dc] of DIRS) {
    const k = analyzeDir(board, r, c, dr, dc, color);
    if (k === 'five' || (color === WHITE && k === 'overline')) return 'five';
    if (k === 'open_four') openFour++;
    else if (k === 'four') four++;
    else if (k === 'open_three') openThree++;
  }
  if (openFour > 0) return 'open_four';
  if (four >= 2) return 'double_four';
  if (four >= 1 && openThree >= 1) return 'four_three';
  if (openThree >= 2) return 'double_three';
  if (four >= 1) return 'four';
  return null;
}

function scoreCell(board: Uint8Array[], r: number, c: number, color: StoneColor): number {
  board[r][c] = color;
  let s = 0;
  let fours = 0;
  let openThrees = 0;
  for (const [dr, dc] of DIRS) {
    const k = analyzeDir(board, r, c, dr, dc, color);
    if (k === 'five') s += 1_000_000;
    else if (k === 'overline') s += color === WHITE ? 1_000_000 : 10;
    else if (k === 'open_four') s += 120_000;
    else if (k === 'four') {
      s += 14_000;
      fours++;
    } else if (k === 'open_three') {
      s += 10_000;
      openThrees++;
    } else if (k === 'sleep_three') s += 1200;
    else if (k === 'open_two') s += 800;
    else if (k === 'sleep_two') s += 160;
    else s += 12;
  }
  if (fours >= 2) s += 90_000;
  if (fours >= 1 && openThrees >= 1) s += 85_000;
  if (openThrees >= 2) s += 55_000;
  s += Math.max(0, 14 - (Math.abs(r - 7) + Math.abs(c - 7))) * 4;
  board[r][c] = EMPTY;
  return s;
}

function chooseDemoAiMove(board: Uint8Array[], aiColor: StoneColor, renju: boolean): { r: number; c: number } | null {
  const opp = oppOf(aiColor);
  const mark = new Uint8Array(BOARD_SIZE * BOARD_SIZE);
  let hasStone = false;
  for (let r = 0; r < BOARD_SIZE; r++) {
    for (let c = 0; c < BOARD_SIZE; c++) {
      if (board[r][c] !== EMPTY) {
        hasStone = true;
        for (let nr = Math.max(0, r - 2); nr <= Math.min(BOARD_SIZE - 1, r + 2); nr++) {
          for (let nc = Math.max(0, c - 2); nc <= Math.min(BOARD_SIZE - 1, c + 2); nc++) {
            if (board[nr][nc] === EMPTY) mark[nr * BOARD_SIZE + nc] = 1;
          }
        }
      }
    }
  }
  if (!hasStone) return { r: 7, c: 7 };
  let best: { r: number; c: number; val: number } | null = null;
  for (let idx = 0; idx < mark.length; idx++) {
    if (!mark[idx]) continue;
    const r = Math.floor(idx / BOARD_SIZE);
    const c = idx % BOARD_SIZE;
    if (renju && aiColor === BLACK && checkRenjuForbidden(board, r, c)) continue;
    const a = scoreCell(board, r, c, aiColor);
    const d = scoreCell(board, r, c, opp);
    const val = a >= 1_000_000 ? 10_000_000 + a : d >= 1_000_000 ? 5_000_000 + d + a * 0.2 : a * 1.06 + d * 0.98;
    if (!best || val > best.val) best = { r, c, val };
  }
  return best ? { r: best.r, c: best.c } : null;
}

// =============================================================================
// 2. LIGHTWEIGHT CUSTOM-SKIN SVG CAT AVATAR RENDERER
// =============================================================================

function safeColor(raw: string | null | undefined, fallback: string): string {
  if (!raw || typeof raw !== 'string') return fallback;
  const s = raw.trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  const match = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/.exec(s);
  if (match) {
    const channels = match.slice(1, 4).map(Number);
    const alpha = match[4] === undefined ? 1 : Number(match[4]);
    if (channels.every((channel) => channel >= 0 && channel <= 255) && alpha >= 0 && alpha <= 1) {
      return s;
    }
  }
  return fallback;
}

const COLLAR_HEX: Record<string, string> = {
  red: '#ef4444',
  blue: '#3b82f6',
  pink: '#f472b6',
  green: '#22c55e',
};

function buildCatAvatarSvg(skin: CatSkinConfig, mood: AvatarMood, collar?: string): string {
  const fur = safeColor(skin.furColor, '#1f2937');
  const earOuter = safeColor(skin.earOuterColor, fur);
  const earInner = safeColor(skin.earInnerColor, '#f4a6b8');
  const eyeTop = safeColor(skin.eyeColorTop, '#facc15');
  const eyeBot = safeColor(skin.eyeColorBottom, eyeTop);
  const pupil = safeColor(skin.pupilColor, '#0f172a');
  const nose = safeColor(skin.noseColor, '#f472b6');
  const blush = safeColor(skin.blushColor, '#fda4af');
  const mask = skin.maskColor ? safeColor(skin.maskColor, '') : '';
  const stripe = skin.stripeColor ? safeColor(skin.stripeColor, '') : '';
  const outline = safeColor(skin.outlineColor, 'rgba(30,20,10,0.28)');
  const collarColor = collar && COLLAR_HEX[collar] ? COLLAR_HEX[collar] : '';
  const gradId = `ey_${Math.random().toString(36).slice(2, 7)}`;

  let eyesSvg = '';
  if (mood === 'happy') {
    eyesSvg = `
      <path d="M16 29 Q20 24 24 29" fill="none" stroke="${eyeTop === '#ffffff' ? '#1f2937' : eyeTop}" stroke-width="2.6" stroke-linecap="round"/>
      <path d="M32 29 Q36 24 40 29" fill="none" stroke="${eyeTop === '#ffffff' ? '#1f2937' : eyeTop}" stroke-width="2.6" stroke-linecap="round"/>
    `;
  } else if (mood === 'surprised') {
    eyesSvg = `
      <circle cx="20" cy="28" r="4.6" fill="url(#${gradId})" stroke="#1f2937" stroke-width="0.9"/>
      <circle cx="36" cy="28" r="4.6" fill="url(#${gradId})" stroke="#1f2937" stroke-width="0.9"/>
      <circle cx="20" cy="28" r="1.8" fill="${pupil}"/>
      <circle cx="36" cy="28" r="1.8" fill="${pupil}"/>
      <circle cx="18.6" cy="26.4" r="1.1" fill="#ffffff"/>
      <circle cx="34.6" cy="26.4" r="1.1" fill="#ffffff"/>
    `;
  } else if (mood === 'think') {
    eyesSvg = `
      <ellipse cx="20" cy="28" rx="4.2" ry="3.3" fill="url(#${gradId})"/>
      <ellipse cx="36" cy="28" rx="4.2" ry="3.3" fill="url(#${gradId})"/>
      <circle cx="21.3" cy="27.2" r="2.0" fill="${pupil}"/>
      <circle cx="37.3" cy="27.2" r="2.0" fill="${pupil}"/>
      <circle cx="19.6" cy="26.3" r="1.0" fill="#ffffff"/>
      <circle cx="35.6" cy="26.3" r="1.0" fill="#ffffff"/>
    `;
  } else {
    eyesSvg = `
      <circle cx="20" cy="28" r="4.1" fill="url(#${gradId})"/>
      <circle cx="36" cy="28" r="4.1" fill="url(#${gradId})"/>
      <circle cx="20.3" cy="28.2" r="2.1" fill="${pupil}"/>
      <circle cx="36.3" cy="28.2" r="2.1" fill="${pupil}"/>
      <circle cx="18.9" cy="26.6" r="1.2" fill="#ffffff"/>
      <circle cx="34.9" cy="26.6" r="1.2" fill="#ffffff"/>
    `;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 56 56" width="44" height="44" aria-hidden="true">
    <defs>
      <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${eyeTop}"/>
        <stop offset="100%" stop-color="${eyeBot}"/>
      </linearGradient>
    </defs>
    <!-- Ears -->
    <path d="M10 25 L13 8 L24 17 Z" fill="${earOuter}" stroke="${outline}" stroke-width="1.3" stroke-linejoin="round"/>
    <path d="M46 25 L43 8 L32 17 Z" fill="${earOuter}" stroke="${outline}" stroke-width="1.3" stroke-linejoin="round"/>
    <path d="M13 21 L15 12 L21 18 Z" fill="${earInner}" opacity="0.82"/>
    <path d="M43 21 L41 12 L35 18 Z" fill="${earInner}" opacity="0.82"/>
    <!-- Head -->
    <ellipse cx="28" cy="30" rx="19" ry="16.5" fill="${fur}" stroke="${outline}" stroke-width="1.4"/>
    ${mask ? `<ellipse cx="28" cy="32" rx="12" ry="9" fill="${mask}" opacity="0.58"/>` : ''}
    ${stripe ? `<path d="M24 15 L25 20 M28 14 L28 20 M32 15 L31 20" stroke="${stripe}" stroke-width="2" stroke-linecap="round" opacity="0.72"/>` : ''}
    <!-- Blush -->
    <ellipse cx="14.5" cy="33.5" rx="3.4" ry="2.1" fill="${blush}" opacity="${mood === 'happy' ? '0.68' : '0.38'}"/>
    <ellipse cx="41.5" cy="33.5" rx="3.4" ry="2.1" fill="${blush}" opacity="${mood === 'happy' ? '0.68' : '0.38'}"/>
    <!-- Eyes -->
    ${eyesSvg}
    <!-- Nose & Mouth -->
    <polygon points="28,31.5 25.7,34 30.3,34" fill="${nose}"/>
    <path d="M24 36.2 Q26 38.2 28 36.2 Q30 38.2 32 36.2" fill="none" stroke="${outline}" stroke-width="1.35" stroke-linecap="round"/>
    <!-- Whiskers -->
    <path d="M8 31 L14 32 M8 35 L14 35 M48 31 L42 32 M48 35 L42 35" stroke="${outline}" stroke-width="1.1" stroke-linecap="round" opacity="0.7"/>
    ${collarColor ? `<path d="M16 45 Q28 49.5 40 45" fill="none" stroke="${collarColor}" stroke-width="3.2" stroke-linecap="round"/><circle cx="28" cy="48.5" r="2.2" fill="#facc15"/>` : ''}
  </svg>`;
}

// =============================================================================
// 3. SUBTLE WEB AUDIO STONE CLACK & CHIME
// =============================================================================

function createGomokuAudio(isMuted: () => boolean, getVolume: () => number) {
  let ctx: AudioContext | null = null;
  function ensureCtx(): AudioContext | null {
    if (isMuted()) return null;
    if (!ctx && typeof AudioContext !== 'undefined') {
      try {
        ctx = new AudioContext();
      } catch {
        return null;
      }
    }
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    return ctx;
  }

  function playStone(isBlack: boolean): void {
    const ac = ensureCtx();
    if (!ac) return;
    const vol = Math.max(0.05, Math.min(1, getVolume())) * 0.22;
    const now = ac.currentTime;
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(isBlack ? 340 : 420, now);
    osc.frequency.exponentialRampToValueAtTime(isBlack ? 95 : 130, now + 0.055);
    gain.gain.setValueAtTime(vol, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.065);
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start(now);
    osc.stop(now + 0.07);
  }

  function playWin(): void {
    const ac = ensureCtx();
    if (!ac) return;
    const vol = Math.max(0.05, Math.min(1, getVolume())) * 0.16;
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, idx) => {
      const t0 = ac.currentTime + idx * 0.085;
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t0);
      gain.gain.setValueAtTime(vol, t0);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.26);
      osc.connect(gain);
      gain.connect(ac.destination);
      osc.start(t0);
      osc.stop(t0 + 0.28);
    });
  }

  function playNotice(): void {
    const ac = ensureCtx();
    if (!ac) return;
    const vol = Math.max(0.05, Math.min(1, getVolume())) * 0.12;
    const now = ac.currentTime;
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, now);
    osc.frequency.exponentialRampToValueAtTime(880, now + 0.09);
    gain.gain.setValueAtTime(vol, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start(now);
    osc.stop(now + 0.13);
  }

  function dispose(): void {
    if (ctx) {
      void ctx.close().catch(() => {});
      ctx = null;
    }
  }

  return { playStone, playWin, playNotice, dispose };
}

// =============================================================================
// 4. STYLES
// =============================================================================

const CSS_TEXT = `
.dg-root {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 6px;
  font-family: "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif;
  user-select: none;
  -webkit-user-select: none;
  color: #2b1f14;
}

.dg-card {
  position: relative;
  width: min(528px, 100%);
  height: min(488px, 100%);
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px 8px;
  border-radius: 18px;
  background: linear-gradient(180deg, rgba(254, 249, 240, 0.96) 0%, rgba(243, 231, 209, 0.96) 100%);
  border: 1.5px solid rgba(139, 94, 42, 0.36);
  box-shadow: 0 14px 36px rgba(38, 22, 8, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.72);
  overflow: hidden;
}

.dg-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  cursor: grab;
  padding: 2px 2px 0;
}

.dg-topbar:active {
  cursor: grabbing;
}

.dg-title-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dg-title {
  font-size: 13px;
  font-weight: 800;
  color: #3a2614;
  white-space: nowrap;
}

.dg-live-pill {
  font-size: 10.5px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.16);
  color: #047857;
  border: 1px solid rgba(16, 185, 129, 0.34);
  white-space: nowrap;
}

.dg-live-pill.demo {
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
  border-color: rgba(245, 158, 11, 0.36);
}

.dg-top-btns {
  display: flex;
  align-items: center;
  gap: 5px;
}

.dg-mini-btn {
  border: 1px solid rgba(139, 94, 42, 0.28);
  background: rgba(255, 253, 248, 0.92);
  color: #4b3420;
  font-size: 11px;
  font-weight: 700;
  padding: 3px 8px;
  border-radius: 8px;
  cursor: pointer;
  transition: background 0.12s ease, transform 0.08s ease;
}

.dg-mini-btn:hover:not(:disabled) {
  background: #fdebd0;
}

.dg-mini-btn:active:not(:disabled) {
  transform: scale(0.95);
}

.dg-mini-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.dg-mini-btn.active {
  background: #c26a1b;
  border-color: #9a4e0c;
  color: #fff;
}

.dg-mini-btn.close {
  color: #b91c1c;
  padding: 3px 7px;
}

.dg-players {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 8px;
}

.dg-player {
  position: relative;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px;
  border-radius: 12px;
  background: rgba(255, 253, 248, 0.85);
  border: 1.5px solid rgba(139, 94, 42, 0.2);
  transition: border-color 0.18s ease, box-shadow 0.18s ease, background 0.18s ease;
  min-width: 0;
}

.dg-player.peer {
  flex-direction: row-reverse;
  text-align: right;
}

.dg-player.is-turn {
  border-color: #d97706;
  background: #fff9eb;
  box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.22);
}

.dg-avatar {
  width: 40px;
  height: 40px;
  border-radius: 11px;
  background: #f5e6cc;
  border: 1px solid rgba(139, 94, 42, 0.24);
  display: grid;
  place-items: center;
  flex-shrink: 0;
  overflow: hidden;
}

.dg-pinfo {
  min-width: 0;
  flex: 1;
}

.dg-pname {
  font-size: 12px;
  font-weight: 800;
  color: #2b1f14;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dg-prole {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10.5px;
  font-weight: 700;
  color: #7c5e3f;
  margin-top: 1px;
}

.dg-stone-dot {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 50%;
}

.dg-stone-dot.black {
  background: radial-gradient(circle at 35% 30%, #52525b, #0f0f12);
}

.dg-stone-dot.white {
  background: radial-gradient(circle at 35% 30%, #ffffff, #d5cbb9);
  border: 1px solid #8f7e69;
}

.dg-score-mid {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1px;
  min-width: 56px;
}

.dg-score-num {
  font-size: 15px;
  font-weight: 900;
  color: #8c4a10;
  font-variant-numeric: tabular-nums;
}

.dg-round-sub {
  font-size: 10px;
  font-weight: 700;
  color: #8a6c4c;
}

.dg-bubble {
  position: absolute;
  top: 46px;
  z-index: 20;
  max-width: 196px;
  padding: 4px 9px;
  border-radius: 10px;
  background: rgba(31, 22, 14, 0.92);
  color: #fffaf0;
  font-size: 11px;
  font-weight: 600;
  pointer-events: none;
  box-shadow: 0 6px 16px rgba(0, 0, 0, 0.26);
  opacity: 0;
  transform: translateY(-4px);
  transition: opacity 0.16s ease, transform 0.16s ease;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dg-player.self .dg-bubble { left: 6px; }
.dg-player.peer .dg-bubble { right: 6px; }
.dg-bubble.show { opacity: 1; transform: translateY(0); }

.dg-main-area {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
}

.dg-board-wrap {
  height: 100%;
  max-height: 334px;
  aspect-ratio: 1 / 1;
  padding: 4px;
  border-radius: 14px;
  background: linear-gradient(145deg, #d7a35d, #9f6a2d);
  box-shadow: 0 8px 20px rgba(72, 42, 12, 0.24);
  flex-shrink: 0;
}

.dg-canvas {
  width: 100%;
  height: 100%;
  display: block;
  border-radius: 10px;
  cursor: pointer;
}

.dg-side {
  width: 158px;
  height: 100%;
  max-height: 334px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 6px;
}

.dg-status-box {
  background: rgba(255, 253, 248, 0.9);
  border: 1px solid rgba(139, 94, 42, 0.22);
  border-radius: 11px;
  padding: 7px 8px;
}

.dg-status-title {
  font-size: 12px;
  font-weight: 800;
  color: #3a2614;
  line-height: 1.3;
}

.dg-status-sub {
  font-size: 10.5px;
  color: #7c5e3f;
  margin-top: 3px;
  line-height: 1.35;
}

.dg-emotes {
  display: grid;
  grid-template-columns: 1fr;
  gap: 4px;
}

.dg-emote-btn {
  border: 1px solid rgba(139, 94, 42, 0.22);
  background: rgba(255, 252, 245, 0.9);
  color: #4b3420;
  font-size: 11px;
  font-weight: 700;
  padding: 4px 7px;
  border-radius: 8px;
  cursor: pointer;
  text-align: left;
  transition: background 0.12s ease;
}

.dg-emote-btn:hover {
  background: #fdebd0;
}

.dg-actions {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.dg-act-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 5px;
}

.dg-btn {
  border: 1px solid rgba(139, 94, 42, 0.28);
  background: #faf1e2;
  color: #3a2614;
  font-size: 11.5px;
  font-weight: 700;
  padding: 6px 6px;
  border-radius: 9px;
  cursor: pointer;
  transition: background 0.12s ease, transform 0.08s ease;
}

.dg-btn:hover:not(:disabled) {
  background: #f8dfb9;
}

.dg-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.dg-btn.primary {
  background: #c26a1b;
  border-color: #9a4e0c;
  color: #ffffff;
}

.dg-btn.primary:hover:not(:disabled) {
  background: #9f5210;
}

.dg-btn.danger {
  color: #b91c1c;
}

.dg-consent {
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: 10px;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 12px;
  background: rgba(26, 20, 14, 0.94);
  color: #fffaf0;
  font-size: 11.5px;
  font-weight: 700;
  box-shadow: 0 10px 24px rgba(0, 0, 0, 0.35);
}

.dg-consent.hidden {
  display: none;
}

.dg-consent-btns {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
}

.dg-cbtn {
  border: 1px solid rgba(255, 255, 255, 0.24);
  background: rgba(255, 255, 255, 0.12);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
  padding: 4px 9px;
  border-radius: 8px;
  cursor: pointer;
}

.dg-cbtn.ok {
  background: #d97706;
  border-color: #f59e0b;
}

.dg-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 10.5px;
  color: #7c5e3f;
  padding: 0 2px;
}

.dg-chk {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  font-weight: 700;
}
`;

// =============================================================================
// 5. CO-OP MODULE FACTORY
// =============================================================================

export function createDualGomokuDemo(): CoopDemoModule {
  let mounted = false;
  let rootEl: HTMLElement | null = null;
  let desktopCfg: CoopDesktopMountConfig | null = null;
  let styleOwned = false;
  let audio: ReturnType<typeof createGomokuAudio> | null = null;

  // Match state
  let roundSeq = 1;
  let renju = false;
  let showCoords = true;
  let showNums = true;
  let moves: MoveRec[] = [];
  let finished = false;
  let winner: 0 | StoneColor = 0;
  let resignedBy: 0 | StoneColor = 0;
  let winLine: Array<{ r: number; c: number }> | null = null;
  let selfScore = 0;
  let peerScore = 0;

  // Live hover & animation state
  let localHover: { r: number; c: number } | null = null;
  let peerHover: { r: number; c: number } | null = null;
  let lastHoverSentAt = 0;
  let lastHoverSentKey = '';
  let pulseAnim: { r: number; c: number; start: number } | null = null;
  let aiTimer: number | null = null;

  // Consent state (undo / rematch)
  let pendingUndoIn = false;
  let pendingUndoOut = false;
  let pendingRematchIn = false;
  let pendingRematchOut = false;

  // Appearance & moods
  let selfMood: AvatarMood = 'normal';
  let peerMood: AvatarMood = 'normal';
  let selfMoodTimer: number | null = null;
  let peerMoodTimer: number | null = null;
  let selfBubbleTimer: number | null = null;
  let peerBubbleTimer: number | null = null;
  let remoteExitTimer: number | null = null;

  // DOM refs
  let canvas: HTMLCanvasElement | null = null;
  let ctx2d: CanvasRenderingContext2D | null = null;
  let selfCardEl: HTMLElement | null = null;
  let peerCardEl: HTMLElement | null = null;
  let selfAvatarEl: HTMLElement | null = null;
  let peerAvatarEl: HTMLElement | null = null;
  let selfNameEl: HTMLElement | null = null;
  let peerNameEl: HTMLElement | null = null;
  let selfRoleEl: HTMLElement | null = null;
  let peerRoleEl: HTMLElement | null = null;
  let selfBubbleEl: HTMLElement | null = null;
  let peerBubbleEl: HTMLElement | null = null;
  let scoreNumEl: HTMLElement | null = null;
  let roundSubEl: HTMLElement | null = null;
  let statusTitleEl: HTMLElement | null = null;
  let statusSubEl: HTMLElement | null = null;
  let btnUndoEl: HTMLButtonElement | null = null;
  let btnResignEl: HTMLButtonElement | null = null;
  let btnRematchEl: HTMLButtonElement | null = null;
  let btnCoordsEl: HTMLButtonElement | null = null;
  let btnNumsEl: HTMLButtonElement | null = null;
  let chkRenjuEl: HTMLInputElement | null = null;
  let moveInfoEl: HTMLElement | null = null;
  let consentEl: HTMLElement | null = null;
  let consentTextEl: HTMLElement | null = null;
  let consentOkEl: HTMLButtonElement | null = null;
  let consentNoEl: HTMLButtonElement | null = null;

  function isLiveMode(): boolean {
    return Boolean(desktopCfg?.sendRelay);
  }

  function isHostRole(): boolean {
    return desktopCfg?.role !== 'guest';
  }

  function getSelfColor(): StoneColor {
    // Round 1: Host = Black, Guest = White; swaps every rematch!
    const hostIsBlack = roundSeq % 2 === 1;
    if (isHostRole()) return hostIsBlack ? BLACK : WHITE;
    return hostIsBlack ? WHITE : BLACK;
  }

  function getPeerColor(): StoneColor {
    return oppOf(getSelfColor());
  }

  function getCurrentTurn(): StoneColor {
    return moves.length % 2 === 0 ? BLACK : WHITE;
  }

  function getSelfSkin(): CatSkinConfig {
    return desktopCfg?.hostAppearance?.skin ?? resolveDemoCatSkin(desktopCfg?.hostBreed || 'black');
  }

  function getPeerSkin(): CatSkinConfig {
    return desktopCfg?.peerAppearance?.skin ?? resolveDemoCatSkin(desktopCfg?.peerBreed || 'orange-tabby');
  }

  function sendRelay(payload: Record<string, unknown>): void {
    desktopCfg?.sendRelay?.(payload);
  }

  function showAvatarBubble(who: 'self' | 'peer', text: string, ms = 2800): void {
    const el = who === 'self' ? selfBubbleEl : peerBubbleEl;
    if (!el) return;
    el.textContent = text;
    el.classList.add('show');
    if (who === 'self') {
      if (selfBubbleTimer !== null) window.clearTimeout(selfBubbleTimer);
      selfBubbleTimer = window.setTimeout(() => {
        selfBubbleTimer = null;
        el.classList.remove('show');
      }, ms);
    } else {
      if (peerBubbleTimer !== null) window.clearTimeout(peerBubbleTimer);
      peerBubbleTimer = window.setTimeout(() => {
        peerBubbleTimer = null;
        el.classList.remove('show');
      }, ms);
    }
  }

  function setMood(who: 'self' | 'peer', mood: AvatarMood, durationMs = 2600): void {
    if (who === 'self') {
      selfMood = mood;
      if (selfMoodTimer !== null) window.clearTimeout(selfMoodTimer);
      if (mood !== 'normal' && durationMs > 0) {
        selfMoodTimer = window.setTimeout(() => {
          selfMoodTimer = null;
          selfMood = 'normal';
          renderAvatars();
        }, durationMs);
      }
    } else {
      peerMood = mood;
      if (peerMoodTimer !== null) window.clearTimeout(peerMoodTimer);
      if (mood !== 'normal' && durationMs > 0) {
        peerMoodTimer = window.setTimeout(() => {
          peerMoodTimer = null;
          peerMood = 'normal';
          renderAvatars();
        }, durationMs);
      }
    }
    renderAvatars();
  }

  function renderAvatars(): void {
    if (selfAvatarEl) {
      selfAvatarEl.innerHTML = buildCatAvatarSvg(
        getSelfSkin(),
        selfMood,
        desktopCfg?.hostAppearance?.collar,
      );
    }
    if (peerAvatarEl) {
      peerAvatarEl.innerHTML = buildCatAvatarSvg(
        getPeerSkin(),
        peerMood,
        desktopCfg?.peerAppearance?.collar,
      );
    }
  }

  function renderConsentBar(): void {
    if (!consentEl || !consentTextEl || !consentOkEl || !consentNoEl) return;
    const peerNick = desktopCfg?.peerNick || '好友猫';
    if (pendingUndoIn) {
      consentTextEl.textContent = `↩️ ${peerNick} 请求悔棋一步，是否同意？`;
      consentOkEl.textContent = '同意悔棋';
      consentNoEl.textContent = '拒绝';
      consentEl.classList.remove('hidden');
      return;
    }
    if (pendingRematchIn) {
      consentTextEl.textContent = `🔄 ${peerNick} 邀请换先再来一局！`;
      consentOkEl.textContent = '再来一局';
      consentNoEl.textContent = '稍等';
      consentEl.classList.remove('hidden');
      return;
    }
    consentEl.classList.add('hidden');
  }

  function renderUi(): void {
    const selfColor = getSelfColor();
    const peerColor = getPeerColor();
    const turn = getCurrentTurn();
    const isMyTurn = !finished && turn === selfColor;

    if (selfNameEl) selfNameEl.textContent = desktopCfg?.hostNick || '我的猫';
    if (peerNameEl) peerNameEl.textContent = desktopCfg?.peerNick || '好友猫';

    if (selfRoleEl) {
      selfRoleEl.innerHTML = `<span class="dg-stone-dot ${selfColor === BLACK ? 'black' : 'white'}"></span>${selfColor === BLACK ? '你执黑' : '你执白'}`;
    }
    if (peerRoleEl) {
      peerRoleEl.innerHTML = `<span class="dg-stone-dot ${peerColor === BLACK ? 'black' : 'white'}"></span>${peerColor === BLACK ? '执黑' : '执白'}`;
    }

    selfCardEl?.classList.toggle('is-turn', !finished && turn === selfColor);
    peerCardEl?.classList.toggle('is-turn', !finished && turn === peerColor);

    if (scoreNumEl) scoreNumEl.textContent = `${selfScore} : ${peerScore}`;
    if (roundSubEl) roundSubEl.textContent = `第 ${roundSeq} 局`;

    if (statusTitleEl && statusSubEl) {
      if (finished) {
        if (resignedBy) {
          const iWon = winner === selfColor;
          statusTitleEl.textContent = iWon ? '🎉 对方认输，你赢啦！' : '🏳️ 你已认输';
          statusSubEl.textContent = '点击「换先再来」立即开启下一局！';
        } else if (winner) {
          const iWon = winner === selfColor;
          statusTitleEl.textContent = iWon ? '🏆 五子连珠，你赢啦！' : `😿 ${desktopCfg?.peerNick || '好友猫'} 获胜`;
          statusSubEl.textContent = `共 ${moves.length} 手 · 下一局自动互换黑白先手`;
        } else {
          statusTitleEl.textContent = '🤝 满盘和棋！';
          statusSubEl.textContent = '旗鼓相当，再来一局分高下~';
        }
      } else if (isMyTurn) {
        const last = moves.length > 0 ? moves[moves.length - 1] : null;
        statusTitleEl.textContent = `轮到你落子（${selfColor === BLACK ? '黑棋' : '白棋'}）`;
        statusSubEl.textContent = last
          ? `对方刚下 ${formatCoord(last.r, last.c)}，点击棋盘落子`
          : '黑棋先手，点击天元或任意交点开局';
      } else {
        const last = moves.length > 0 ? moves[moves.length - 1] : null;
        statusTitleEl.textContent = `等待 ${desktopCfg?.peerNick || '好友猫'} 落子…`;
        statusSubEl.textContent = last
          ? `你刚落子 ${formatCoord(last.r, last.c)}，实时同步中`
          : '等待执黑方落第一子';
      }
    }

    if (moveInfoEl) {
      const last = moves.length > 0 ? moves[moves.length - 1] : null;
      moveInfoEl.textContent = last
        ? `第 ${moves.length} 手 · ${formatCoord(last.r, last.c)}`
        : '第 0 手 · 未开局';
    }

    if (btnUndoEl) {
      const canUndo = !finished && moves.length > 0 && !pendingUndoOut && !pendingUndoIn;
      btnUndoEl.disabled = !canUndo;
      btnUndoEl.textContent = pendingUndoOut ? '等对方同意…' : '↩️ 悔棋';
    }
    if (btnResignEl) {
      btnResignEl.disabled = finished || moves.length === 0;
    }
    if (btnRematchEl) {
      btnRematchEl.disabled = !finished && moves.length === 0;
      btnRematchEl.textContent = pendingRematchOut ? '等待对方接受…' : '🔄 换先再来一局';
    }
    if (chkRenjuEl) {
      chkRenjuEl.checked = renju;
      chkRenjuEl.disabled = moves.length > 0;
    }
    btnCoordsEl?.classList.toggle('active', showCoords);
    btnNumsEl?.classList.toggle('active', showNums);

    renderConsentBar();
    drawBoard();
  }

  // ===========================================================================
  // 6. CANVAS BOARD RENDERER
  // ===========================================================================

  function getMetrics() {
    if (!canvas) return { dpr: 1, size: 320, pad: 22, step: 20 };
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const cssSize = Math.max(220, Math.round(rect.width || 320));
    const px = Math.round(cssSize * dpr);
    if (canvas.width !== px || canvas.height !== px) {
      canvas.width = px;
      canvas.height = px;
    }
    const pad = showCoords ? cssSize * 0.072 : cssSize * 0.05;
    const step = (cssSize - pad * 2) / (BOARD_SIZE - 1);
    return { dpr, size: cssSize, pad, step };
  }

  function drawBoard(): void {
    if (!canvas || !ctx2d) return;
    const { dpr, size, pad, step } = getMetrics();
    const g = ctx2d;
    const board = buildBoardFromMoves(moves);

    g.save();
    g.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Warm Kaya wood surface
    const wood = g.createLinearGradient(0, 0, size, size);
    wood.addColorStop(0, '#f3d7a3');
    wood.addColorStop(0.5, '#e8c17e');
    wood.addColorStop(1, '#d6a45d');
    g.fillStyle = wood;
    g.fillRect(0, 0, size, size);

    // Subtle wood grain
    g.strokeStyle = 'rgba(130, 82, 26, 0.05)';
    g.lineWidth = 1;
    for (let y = 7; y < size; y += 10) {
      g.beginPath();
      g.moveTo(0, y);
      g.bezierCurveTo(size * 0.35, y + 1.8, size * 0.65, y - 1.8, size, y);
      g.stroke();
    }

    // Grid lines
    g.strokeStyle = 'rgba(84, 52, 18, 0.72)';
    g.lineWidth = 0.95;
    for (let i = 0; i < BOARD_SIZE; i++) {
      const p = pad + i * step;
      g.beginPath();
      g.moveTo(pad, p);
      g.lineTo(size - pad, p);
      g.stroke();
      g.beginPath();
      g.moveTo(p, pad);
      g.lineTo(p, size - pad);
      g.stroke();
    }
    g.strokeStyle = 'rgba(84, 52, 18, 0.86)';
    g.lineWidth = 1.4;
    g.strokeRect(pad, pad, step * (BOARD_SIZE - 1), step * (BOARD_SIZE - 1));

    // Coordinates
    if (showCoords) {
      g.fillStyle = 'rgba(84, 52, 18, 0.76)';
      g.font = `600 ${Math.max(8, Math.round(step * 0.36))}px Consolas, monospace`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      for (let i = 0; i < BOARD_SIZE; i++) {
        g.fillText(COL_LETTERS[i], pad + i * step, pad * 0.45);
        g.fillText(String(BOARD_SIZE - i), pad * 0.45, pad + i * step);
      }
    }

    // Star points
    g.fillStyle = '#543412';
    for (const [sr, sc] of STAR_POINTS) {
      g.beginPath();
      g.arc(pad + sc * step, pad + sr * step, Math.max(2.2, step * 0.11), 0, Math.PI * 2);
      g.fill();
    }

    // Win line highlight
    if (winLine && winLine.length >= 2) {
      const first = winLine[0];
      const last = winLine[winLine.length - 1];
      g.save();
      g.strokeStyle = 'rgba(245, 158, 11, 0.8)';
      g.lineWidth = step * 0.4;
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(pad + first.c * step, pad + first.r * step);
      g.lineTo(pad + last.c * step, pad + last.r * step);
      g.stroke();
      g.restore();
    }

    // Stones
    const stoneR = step * 0.44;
    const lastMove = moves.length > 0 ? moves[moves.length - 1] : null;
    moves.forEach((mv, idx) => {
      const cx = pad + mv.c * step;
      const cy = pad + mv.r * step;
      g.save();
      g.shadowColor = 'rgba(30, 18, 6, 0.34)';
      g.shadowBlur = 3.5;
      g.shadowOffsetX = 1;
      g.shadowOffsetY = 1.8;
      const sg = g.createRadialGradient(
        cx - stoneR * 0.3,
        cy - stoneR * 0.3,
        stoneR * 0.1,
        cx,
        cy,
        stoneR,
      );
      if (mv.color === BLACK) {
        sg.addColorStop(0, '#5a5f6b');
        sg.addColorStop(0.55, '#1b1b1f');
        sg.addColorStop(1, '#09090b');
      } else {
        sg.addColorStop(0, '#ffffff');
        sg.addColorStop(0.72, '#f3efe6');
        sg.addColorStop(1, '#cec4b3');
      }
      g.beginPath();
      g.arc(cx, cy, stoneR, 0, Math.PI * 2);
      g.fillStyle = sg;
      g.fill();
      g.restore();

      if (mv.color === WHITE) {
        g.beginPath();
        g.arc(cx, cy, stoneR, 0, Math.PI * 2);
        g.strokeStyle = 'rgba(130, 114, 92, 0.56)';
        g.lineWidth = 0.9;
        g.stroke();
      }

      const isLast = lastMove === mv;
      if (showNums) {
        g.fillStyle = isLast
          ? '#fbbf24'
          : mv.color === BLACK
            ? 'rgba(255,255,255,0.84)'
            : 'rgba(42,31,20,0.8)';
        const num = idx + 1;
        g.font = `${isLast ? '800' : '600'} ${Math.max(8, Math.round(stoneR * (num >= 100 ? 0.74 : 0.9)))}px Consolas, sans-serif`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(String(num), cx, cy + 0.5);
      } else if (isLast) {
        g.beginPath();
        g.arc(cx, cy, stoneR * 0.28, 0, Math.PI * 2);
        g.fillStyle = '#ef4444';
        g.fill();
      }
      if (isLast) {
        g.beginPath();
        g.arc(cx, cy, stoneR + 2, 0, Math.PI * 2);
        g.strokeStyle = '#ef4444';
        g.lineWidth = 1.8;
        g.stroke();
      }
    });

    // Live peer hover aim ring (real-time multiplayer presence!)
    if (peerHover && !finished && board[peerHover.r][peerHover.c] === EMPTY) {
      const px = pad + peerHover.c * step;
      const py = pad + peerHover.r * step;
      g.save();
      g.setLineDash([3, 3]);
      g.beginPath();
      g.arc(px, py, stoneR * 0.92, 0, Math.PI * 2);
      g.strokeStyle = 'rgba(217, 119, 6, 0.78)';
      g.lineWidth = 1.8;
      g.stroke();
      g.restore();
    }

    // Local hover ghost stone (when it's my turn)
    const selfColor = getSelfColor();
    if (localHover && !finished && getCurrentTurn() === selfColor && board[localHover.r][localHover.c] === EMPTY) {
      const hx = pad + localHover.c * step;
      const hy = pad + localHover.r * step;
      const forb = renju && selfColor === BLACK ? checkRenjuForbidden(board, localHover.r, localHover.c) : null;
      if (forb) {
        g.strokeStyle = '#dc2626';
        g.lineWidth = 2.2;
        const off = stoneR * 0.5;
        g.beginPath();
        g.moveTo(hx - off, hy - off);
        g.lineTo(hx + off, hy + off);
        g.moveTo(hx + off, hy - off);
        g.lineTo(hx - off, hy + off);
        g.stroke();
      } else {
        g.beginPath();
        g.arc(hx, hy, stoneR, 0, Math.PI * 2);
        g.fillStyle = selfColor === BLACK ? 'rgba(18,18,22,0.38)' : 'rgba(255,255,255,0.65)';
        g.fill();
        g.strokeStyle = selfColor === BLACK ? 'rgba(0,0,0,0.45)' : 'rgba(120,104,84,0.6)';
        g.lineWidth = 1;
        g.stroke();
      }
    }

    // Placement pulse ripple
    if (pulseAnim) {
      const elapsed = performance.now() - pulseAnim.start;
      if (elapsed < 520) {
        const t = elapsed / 520;
        g.beginPath();
        g.arc(pad + pulseAnim.c * step, pad + pulseAnim.r * step, stoneR + t * step * 0.7, 0, Math.PI * 2);
        g.strokeStyle = `rgba(239, 68, 68, ${((1 - t) * 0.72).toFixed(3)})`;
        g.lineWidth = 2 * (1 - t * 0.5);
        g.stroke();
        requestAnimationFrame(drawBoard);
      } else {
        pulseAnim = null;
      }
    }

    g.restore();
  }

  function pointerToCell(ev: MouseEvent): { r: number; c: number } | null {
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const { pad, step } = getMetrics();
    const x = ev.clientX - rect.left;
    const y = ev.clientY - rect.top;
    const c = Math.round((x - pad) / step);
    const r = Math.round((y - pad) / step);
    if (!inBounds(r, c)) return null;
    if (Math.hypot(x - (pad + c * step), y - (pad + r * step)) > step * 0.52) return null;
    return { r, c };
  }

  // ===========================================================================
  // 7. MOVE APPLICATION & REAL-TIME SYNC HANDLERS
  // ===========================================================================

  function applyMove(r: number, c: number, color: StoneColor, fromRemote: boolean): boolean {
    if (finished || !inBounds(r, c)) return false;
    if (getCurrentTurn() !== color) return false;
    const board = buildBoardFromMoves(moves);
    if (board[r][c] !== EMPTY) return false;

    if (renju && color === BLACK) {
      const forb = checkRenjuForbidden(board, r, c);
      if (forb) {
        if (!fromRemote) {
          showAvatarBubble('self', `⛔ ${forb}，请换个落点！`, 2400);
          audio?.playNotice();
        }
        return false;
      }
    }

    moves.push({ r, c, color });
    board[r][c] = color;
    pendingUndoIn = false;
    pendingUndoOut = false;
    if (fromRemote) peerHover = null;

    pulseAnim = { r, c, start: performance.now() };
    audio?.playStone(color === BLACK);

    const isSelfMove = color === getSelfColor();
    const win = checkWinAt(board, r, c, renju);
    if (win) {
      finished = true;
      winner = win.winner;
      winLine = win.line;
      if (isSelfMove) {
        selfScore += 1;
        setMood('self', 'happy', 6000);
        setMood('peer', 'surprised', 6000);
        showAvatarBubble('self', '🏆 五子连珠！承让啦喵~', 3600);
      } else {
        peerScore += 1;
        setMood('peer', 'happy', 6000);
        setMood('self', 'surprised', 6000);
        showAvatarBubble('peer', '🏆 耶！五连拿下这局！', 3600);
      }
      audio?.playWin();
    } else if (moves.length >= BOARD_SIZE * BOARD_SIZE) {
      finished = true;
      winner = 0;
      showAvatarBubble('self', '🤝 满盘和棋！', 3200);
    } else {
      const threat = detectThreat(board, r, c, color);
      if (threat === 'open_four' || threat === 'four_three' || threat === 'double_four') {
        setMood(isSelfMove ? 'self' : 'peer', 'happy', 2600);
        setMood(isSelfMove ? 'peer' : 'self', 'surprised', 2600);
        showAvatarBubble(isSelfMove ? 'self' : 'peer', '⚡ 杀招已出，小心接招！', 2400);
      }
    }

    renderUi();

    if (!fromRemote) {
      sendRelay({
        t: 'v_gomoku_move',
        round: roundSeq,
        seq: moves.length - 1,
        r,
        c,
        color,
      });
      // In solo/demo mode (no live peer), let AI cat reply automatically!
      if (!isLiveMode() && !finished) {
        scheduleDemoAiReply();
      }
    }
    return true;
  }

  function scheduleDemoAiReply(): void {
    if (aiTimer !== null) window.clearTimeout(aiTimer);
    setMood('peer', 'think', 1500);
    aiTimer = window.setTimeout(() => {
      aiTimer = null;
      if (!mounted || finished || isLiveMode()) return;
      const aiColor = getPeerColor();
      if (getCurrentTurn() !== aiColor) return;
      const board = buildBoardFromMoves(moves);
      const mv = chooseDemoAiMove(board, aiColor, renju);
      if (mv) applyMove(mv.r, mv.c, aiColor, true);
    }, 360);
  }

  function resetForRound(nextRound: number, nextRenju: boolean): void {
    if (aiTimer !== null) {
      window.clearTimeout(aiTimer);
      aiTimer = null;
    }
    roundSeq = nextRound;
    renju = nextRenju;
    moves = [];
    finished = false;
    winner = 0;
    resignedBy = 0;
    winLine = null;
    peerHover = null;
    pendingUndoIn = false;
    pendingUndoOut = false;
    pendingRematchIn = false;
    pendingRematchOut = false;
    selfMood = 'normal';
    peerMood = 'normal';
    renderAvatars();
    renderUi();

    if (!isLiveMode() && getCurrentTurn() === getPeerColor()) {
      scheduleDemoAiReply();
    }
  }

  function performUndo(fromRemote: boolean): void {
    if (moves.length === 0 || finished) return;
    if (!isLiveMode()) {
      // Demo mode: pop peer reply + self move
      const popped = moves.pop();
      if (popped && popped.color !== getSelfColor() && moves.length > 0) {
        moves.pop();
      }
    } else {
      moves.pop();
    }
    pendingUndoIn = false;
    pendingUndoOut = false;
    peerHover = null;
    showAvatarBubble(fromRemote ? 'peer' : 'self', '↩️ 已悔棋一步~', 2200);
    audio?.playNotice();
    renderUi();
  }

  function sendHoverThrottled(cell: { r: number; c: number } | null): void {
    if (!isLiveMode() || finished) return;
    if (cell === null) {
      if (lastHoverSentKey !== '') {
        lastHoverSentKey = '';
        sendRelay({ t: 'v_gomoku_hover', round: roundSeq, off: 1 });
      }
      return;
    }
    const key = `${cell.r},${cell.c}`;
    const now = performance.now();
    if (key === lastHoverSentKey || now - lastHoverSentAt < 90) return;
    lastHoverSentKey = key;
    lastHoverSentAt = now;
    sendRelay({ t: 'v_gomoku_hover', round: roundSeq, r: cell.r, c: cell.c });
  }

  function handleRemoteRelay(msg: Record<string, unknown>): void {
    if (!mounted) return;
    const t = String(msg.t || '');

    if (t === 'v_gomoku_exit') {
      showAvatarBubble('peer', '🚪 好友已结束双猫五子棋~', 1400);
      const exitCb = desktopCfg?.onExitRequested;
      if (remoteExitTimer !== null) window.clearTimeout(remoteExitTimer);
      remoteExitTimer = window.setTimeout(() => {
        remoteExitTimer = null;
        if (mounted) exitCb?.();
      }, 220);
      return;
    }

    if (t === 'v_gomoku_hover') {
      const msgRound = Number(msg.round ?? roundSeq);
      if (msgRound !== roundSeq) return;
      if (msg.off) {
        peerHover = null;
      } else {
        const r = Number(msg.r);
        const c = Number(msg.c);
        peerHover = inBounds(r, c) ? { r, c } : null;
      }
      drawBoard();
      return;
    }

    if (t === 'v_gomoku_move') {
      const msgRound = Number(msg.round ?? 1);
      const seq = Number(msg.seq ?? -1);
      const r = Number(msg.r);
      const c = Number(msg.c);
      const color = (Number(msg.color) === WHITE ? WHITE : BLACK) as StoneColor;

      if (msgRound > roundSeq) {
        // Peer already advanced round; ask for full state sync
        sendRelay({ t: 'v_gomoku_state_req' });
        return;
      }
      if (msgRound !== roundSeq) return;
      if (seq !== moves.length) {
        sendRelay({ t: 'v_gomoku_state_req' });
        return;
      }
      applyMove(r, c, color, true);
      return;
    }

    if (t === 'v_gomoku_rule') {
      const msgRound = Number(msg.round ?? roundSeq);
      if (msgRound === roundSeq && moves.length === 0) {
        renju = Boolean(msg.renju);
        showAvatarBubble('peer', renju ? '⚖️ 切换为黑方禁手规则' : '🎲 切换为自由无禁手规则', 2200);
        renderUi();
      }
      return;
    }

    if (t === 'v_gomoku_undo_req') {
      const msgRound = Number(msg.round ?? roundSeq);
      if (msgRound !== roundSeq || finished || moves.length === 0) return;
      if (pendingUndoOut) {
        // Simultaneous undo request -> accept immediately without deadlock!
        sendRelay({ t: 'v_gomoku_undo_res', round: roundSeq, accepted: true });
        performUndo(true);
        return;
      }
      pendingUndoIn = true;
      audio?.playNotice();
      renderUi();
      return;
    }

    if (t === 'v_gomoku_undo_res') {
      const msgRound = Number(msg.round ?? roundSeq);
      if (msgRound !== roundSeq) return;
      pendingUndoOut = false;
      if (msg.accepted) {
        performUndo(false);
      } else {
        showAvatarBubble('peer', '😼 落子无悔，继续下吧~', 2400);
        renderUi();
      }
      return;
    }

    if (t === 'v_gomoku_resign') {
      const msgRound = Number(msg.round ?? roundSeq);
      if (msgRound !== roundSeq || finished) return;
      const by = (Number(msg.byColor) === WHITE ? WHITE : BLACK) as StoneColor;
      resignedBy = by;
      finished = true;
      winner = oppOf(by);
      if (winner === getSelfColor()) selfScore += 1;
      else peerScore += 1;
      setMood('self', winner === getSelfColor() ? 'happy' : 'normal', 4000);
      showAvatarBubble('peer', '🏳️ 这盘认输啦，下局再战！', 3200);
      audio?.playWin();
      renderUi();
      return;
    }

    if (t === 'v_gomoku_rematch_req') {
      const nextRound = Number(msg.nextRound ?? roundSeq + 1);
      const nextRenju = typeof msg.renju === 'boolean' ? msg.renju : renju;
      if (pendingRematchOut || nextRound === roundSeq) {
        // Simultaneous rematch click -> accept immediately without deadlock!
        sendRelay({ t: 'v_gomoku_rematch_res', accepted: true, nextRound: Math.max(roundSeq + 1, nextRound), renju: nextRenju });
        resetForRound(Math.max(roundSeq + 1, nextRound), nextRenju);
        showAvatarBubble('peer', '🔥 默契再来一局，已互换先手！', 2600);
        return;
      }
      pendingRematchIn = true;
      audio?.playNotice();
      renderUi();
      return;
    }

    if (t === 'v_gomoku_rematch_res') {
      pendingRematchOut = false;
      if (msg.accepted) {
        const nextRound = Math.max(roundSeq + 1, Number(msg.nextRound ?? roundSeq + 1));
        const nextRenju = typeof msg.renju === 'boolean' ? msg.renju : renju;
        resetForRound(nextRound, nextRenju);
        showAvatarBubble('peer', '🔄 新一局开始，已互换黑白！', 2600);
      } else {
        showAvatarBubble('peer', '稍等一下再开下一局喵~', 2200);
        renderUi();
      }
      return;
    }

    if (t === 'v_gomoku_emote') {
      const emote = getQuickEmoteById(msg.id);
      if (!emote) return;
      setMood('peer', emote.mood, 2600);
      showAvatarBubble('peer', emote.text, 2800);
      audio?.playNotice();
      return;
    }

    if (t === 'v_gomoku_state_req') {
      sendRelay({
        t: 'v_gomoku_state_sync',
        round: roundSeq,
        renju,
        moves,
        resignedBy,
        hostScore: isHostRole() ? selfScore : peerScore,
        guestScore: isHostRole() ? peerScore : selfScore,
      });
      return;
    }

    if (t === 'v_gomoku_state_sync') {
      const rawRound = Number(msg.round ?? 1);
      const rSeq = Number.isInteger(rawRound) && rawRound >= 1 && rawRound <= 1_000_000 ? rawRound : null;
      const sanitizedMoves = sanitizeStateMoves(msg.moves);
      const rawResignedBy = Number(msg.resignedBy ?? 0);
      const nextResignedBy = rawResignedBy === BLACK || rawResignedBy === WHITE ? rawResignedBy : rawResignedBy === 0 ? 0 : null;
      const hScore = Number(msg.hostScore);
      const gScore = Number(msg.guestScore);
      const validScores = Number.isInteger(hScore) && Number.isInteger(gScore) && hScore >= 0 && hScore <= 1_000_000 && gScore >= 0 && gScore <= 1_000_000;
      if (rSeq === null || sanitizedMoves === null || nextResignedBy === null || !validScores) return;
      if (rSeq > roundSeq || (rSeq === roundSeq && sanitizedMoves.length > moves.length)) {
        roundSeq = rSeq;
        renju = Boolean(msg.renju);
        moves = sanitizedMoves;
        resignedBy = nextResignedBy;
        const board = buildBoardFromMoves(moves);
        const last = moves.length > 0 ? moves[moves.length - 1] : null;
        const win = last ? checkWinAt(board, last.r, last.c, renju) : null;
        if (resignedBy) {
          finished = true;
          winner = oppOf(resignedBy);
          winLine = null;
        } else if (win) {
          finished = true;
          winner = win.winner;
          winLine = win.line;
        } else {
          finished = moves.length >= BOARD_SIZE * BOARD_SIZE;
          winner = 0;
          winLine = null;
        }
        selfScore = isHostRole() ? hScore : gScore;
        peerScore = isHostRole() ? gScore : hScore;
        renderUi();
      }
    }
  }

  // ===========================================================================
  // 8. MOUNT / UNMOUNT LIFECYCLE
  // ===========================================================================

  function mount(container: HTMLElement, ctx?: CoopDemoMountContext): void {
    unmount();
    mounted = true;
    desktopCfg = ctx?.desktop ?? null;

    if (!document.getElementById(STYLE_ID)) {
      const styleEl = document.createElement('style');
      styleEl.id = STYLE_ID;
      styleEl.textContent = CSS_TEXT;
      document.head.appendChild(styleEl);
      styleOwned = true;
    }

    audio = createGomokuAudio(
      () => Boolean(desktopCfg?.isSoundMuted?.()),
      () => desktopCfg?.getSoundVolume?.() ?? 0.8,
    );

    const live = isLiveMode();
    rootEl = document.createElement('div');
    rootEl.className = 'dg-root';
    rootEl.innerHTML = `
      <div class="dg-card">
        <div class="dg-topbar" id="dg-drag-bar">
          <div class="dg-title-wrap">
            <span class="dg-title">⚫ 双猫五子棋</span>
            <span class="dg-live-pill ${live ? '' : 'demo'}">${live ? '● 实时联机中' : '🐾 陪练演示'}</span>
          </div>
          <div class="dg-top-btns">
            <button type="button" class="dg-mini-btn active" id="dg-btn-coords" title="切换坐标显示">坐标</button>
            <button type="button" class="dg-mini-btn active" id="dg-btn-nums" title="切换手数编号">手数</button>
            <button type="button" class="dg-mini-btn close" id="dg-btn-exit" title="退出双猫五子棋">✕</button>
          </div>
        </div>

        <div class="dg-players">
          <div class="dg-player self" id="dg-self-card">
            <div class="dg-avatar" id="dg-self-avatar"></div>
            <div class="dg-pinfo">
              <div class="dg-pname" id="dg-self-name">我的猫</div>
              <div class="dg-prole" id="dg-self-role"></div>
            </div>
            <div class="dg-bubble" id="dg-self-bubble"></div>
          </div>
          <div class="dg-score-mid">
            <div class="dg-score-num" id="dg-score-num">0 : 0</div>
            <div class="dg-round-sub" id="dg-round-sub">第 1 局</div>
          </div>
          <div class="dg-player peer" id="dg-peer-card">
            <div class="dg-avatar" id="dg-peer-avatar"></div>
            <div class="dg-pinfo">
              <div class="dg-pname" id="dg-peer-name">好友猫</div>
              <div class="dg-prole" id="dg-peer-role"></div>
            </div>
            <div class="dg-bubble" id="dg-peer-bubble"></div>
          </div>
        </div>

        <div class="dg-main-area">
          <div class="dg-board-wrap">
            <canvas class="dg-canvas" id="dg-canvas" width="330" height="330" aria-label="双猫实时五子棋棋盘"></canvas>
          </div>
          <div class="dg-side">
            <div class="dg-status-box">
              <div class="dg-status-title" id="dg-status-title">准备开局…</div>
              <div class="dg-status-sub" id="dg-status-sub">点击棋盘落子</div>
            </div>
            <div class="dg-emotes" id="dg-emotes"></div>
            <div class="dg-actions">
              <div class="dg-act-row">
                <button type="button" class="dg-btn" id="dg-btn-undo">↩️ 悔棋</button>
                <button type="button" class="dg-btn danger" id="dg-btn-resign">🏳️ 认输</button>
              </div>
              <button type="button" class="dg-btn primary" id="dg-btn-rematch">🔄 换先再来一局</button>
            </div>
          </div>
        </div>

        <div class="dg-footer">
          <label class="dg-chk">
            <input type="checkbox" id="dg-chk-renju" />
            <span>黑方禁手（三三/四四/长连）</span>
          </label>
          <span id="dg-move-info">第 0 手 · 未开局</span>
        </div>

        <div class="dg-consent hidden" id="dg-consent">
          <span id="dg-consent-text"></span>
          <div class="dg-consent-btns">
            <button type="button" class="dg-cbtn ok" id="dg-consent-ok">同意</button>
            <button type="button" class="dg-cbtn" id="dg-consent-no">拒绝</button>
          </div>
        </div>
      </div>
    `;
    container.appendChild(rootEl);

    const q = <T extends HTMLElement>(id: string): T | null => rootEl?.querySelector(`#${id}`) ?? null;
    canvas = q<HTMLCanvasElement>('dg-canvas');
    ctx2d = canvas?.getContext('2d') ?? null;
    selfCardEl = q('dg-self-card');
    peerCardEl = q('dg-peer-card');
    selfAvatarEl = q('dg-self-avatar');
    peerAvatarEl = q('dg-peer-avatar');
    selfNameEl = q('dg-self-name');
    peerNameEl = q('dg-peer-name');
    selfRoleEl = q('dg-self-role');
    peerRoleEl = q('dg-peer-role');
    selfBubbleEl = q('dg-self-bubble');
    peerBubbleEl = q('dg-peer-bubble');
    scoreNumEl = q('dg-score-num');
    roundSubEl = q('dg-round-sub');
    statusTitleEl = q('dg-status-title');
    statusSubEl = q('dg-status-sub');
    btnUndoEl = q<HTMLButtonElement>('dg-btn-undo');
    btnResignEl = q<HTMLButtonElement>('dg-btn-resign');
    btnRematchEl = q<HTMLButtonElement>('dg-btn-rematch');
    btnCoordsEl = q<HTMLButtonElement>('dg-btn-coords');
    btnNumsEl = q<HTMLButtonElement>('dg-btn-nums');
    chkRenjuEl = q<HTMLInputElement>('dg-chk-renju');
    moveInfoEl = q('dg-move-info');
    consentEl = q('dg-consent');
    consentTextEl = q('dg-consent-text');
    consentOkEl = q<HTMLButtonElement>('dg-consent-ok');
    consentNoEl = q<HTMLButtonElement>('dg-consent-no');

    // Drag bar for frameless desktop window
    q('dg-drag-bar')?.addEventListener('mousedown', (ev) => {
      if ((ev.target as HTMLElement)?.closest('button')) return;
      desktopCfg?.onDragWindowRequested?.();
    });

    q('dg-btn-exit')?.addEventListener('click', () => {
      sendRelay({ t: 'v_gomoku_exit' });
      desktopCfg?.onExitRequested?.();
    });

    btnCoordsEl?.addEventListener('click', () => {
      showCoords = !showCoords;
      renderUi();
    });
    btnNumsEl?.addEventListener('click', () => {
      showNums = !showNums;
      renderUi();
    });

    // Quick emote buttons
    const emotesWrap = q('dg-emotes');
    if (emotesWrap) {
      for (const em of QUICK_EMOTES) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'dg-emote-btn';
        b.textContent = em.label;
        b.addEventListener('click', () => {
          setMood('self', em.mood, 2400);
          showAvatarBubble('self', em.text, 2600);
          sendRelay({ t: 'v_gomoku_emote', id: em.id });
        });
        emotesWrap.appendChild(b);
      }
    }

    // Board interactions
    canvas?.addEventListener('mousemove', (ev) => {
      const cell = pointerToCell(ev);
      const changed =
        (!localHover && cell) ||
        (localHover && !cell) ||
        (localHover && cell && (localHover.r !== cell.r || localHover.c !== cell.c));
      if (changed) {
        localHover = cell;
        drawBoard();
        if (!finished && getCurrentTurn() === getSelfColor()) {
          sendHoverThrottled(cell);
        }
      }
    });
    canvas?.addEventListener('mouseleave', () => {
      if (localHover) {
        localHover = null;
        drawBoard();
        sendHoverThrottled(null);
      }
    });
    canvas?.addEventListener('click', (ev) => {
      const cell = pointerToCell(ev);
      if (!cell || finished) return;
      if (getCurrentTurn() !== getSelfColor()) {
        showAvatarBubble('self', '还没轮到你落子喵~', 1800);
        return;
      }
      sendHoverThrottled(null);
      applyMove(cell.r, cell.c, getSelfColor(), false);
    });

    // Undo / Resign / Rematch / Renju
    btnUndoEl?.addEventListener('click', () => {
      if (finished || moves.length === 0 || pendingUndoOut || pendingUndoIn) return;
      if (!isLiveMode()) {
        performUndo(false);
        return;
      }
      pendingUndoOut = true;
      sendRelay({ t: 'v_gomoku_undo_req', round: roundSeq, seq: moves.length });
      showAvatarBubble('self', '↩️ 向对方申请悔棋中…', 2200);
      renderUi();
    });

    btnResignEl?.addEventListener('click', () => {
      if (finished || moves.length === 0) return;
      resignedBy = getSelfColor();
      finished = true;
      winner = getPeerColor();
      peerScore += 1;
      sendRelay({ t: 'v_gomoku_resign', round: roundSeq, byColor: resignedBy });
      showAvatarBubble('self', '🏳️ 这局认输，换先再来！', 2800);
      renderUi();
    });

    btnRematchEl?.addEventListener('click', () => {
      if (!finished && moves.length === 0) return;
      if (!isLiveMode()) {
        resetForRound(roundSeq + 1, renju);
        showAvatarBubble('self', '🔄 换先开始新一局！', 2200);
        return;
      }
      if (pendingRematchIn) {
        sendRelay({ t: 'v_gomoku_rematch_res', accepted: true, nextRound: roundSeq + 1, renju });
        resetForRound(roundSeq + 1, renju);
        return;
      }
      if (pendingRematchOut) return;
      pendingRematchOut = true;
      sendRelay({ t: 'v_gomoku_rematch_req', nextRound: roundSeq + 1, renju });
      showAvatarBubble('self', '🔄 邀请对方换先再来一局~', 2400);
      renderUi();
    });

    chkRenjuEl?.addEventListener('change', () => {
      if (moves.length > 0) return;
      renju = Boolean(chkRenjuEl?.checked);
      sendRelay({ t: 'v_gomoku_rule', round: roundSeq, renju });
      renderUi();
    });

    consentOkEl?.addEventListener('click', () => {
      if (pendingUndoIn) {
        pendingUndoIn = false;
        sendRelay({ t: 'v_gomoku_undo_res', round: roundSeq, accepted: true });
        performUndo(true);
      } else if (pendingRematchIn) {
        pendingRematchIn = false;
        sendRelay({ t: 'v_gomoku_rematch_res', accepted: true, nextRound: roundSeq + 1, renju });
        resetForRound(roundSeq + 1, renju);
      }
    });

    consentNoEl?.addEventListener('click', () => {
      if (pendingUndoIn) {
        pendingUndoIn = false;
        sendRelay({ t: 'v_gomoku_undo_res', round: roundSeq, accepted: false });
        renderUi();
      } else if (pendingRematchIn) {
        pendingRematchIn = false;
        sendRelay({ t: 'v_gomoku_rematch_res', accepted: false });
        renderUi();
      }
    });

    // Reset state for new session
    roundSeq = 1;
    renju = false;
    moves = [];
    finished = false;
    winner = 0;
    resignedBy = 0;
    winLine = null;
    selfScore = 0;
    peerScore = 0;
    localHover = null;
    peerHover = null;
    pendingUndoIn = false;
    pendingUndoOut = false;
    pendingRematchIn = false;
    pendingRematchOut = false;
    selfMood = 'normal';
    peerMood = 'normal';

    renderAvatars();
    renderUi();

    // Instant stage ready (no heavy 3D assets to load -> 0ms!)
    desktopCfg?.onLoadingProgress?.('棋盘与双猫就绪！', 1.0);
    desktopCfg?.onStageReady?.();

    if (!isLiveMode() && getCurrentTurn() === getPeerColor()) {
      scheduleDemoAiReply();
    }
  }

  function unmount(): void {
    if (!mounted) return;
    mounted = false;
    if (aiTimer !== null) {
      window.clearTimeout(aiTimer);
      aiTimer = null;
    }
    if (selfMoodTimer !== null) window.clearTimeout(selfMoodTimer);
    if (peerMoodTimer !== null) window.clearTimeout(peerMoodTimer);
    if (selfBubbleTimer !== null) window.clearTimeout(selfBubbleTimer);
    if (peerBubbleTimer !== null) window.clearTimeout(peerBubbleTimer);
    if (remoteExitTimer !== null) window.clearTimeout(remoteExitTimer);
    selfMoodTimer = null;
    peerMoodTimer = null;
    selfBubbleTimer = null;
    peerBubbleTimer = null;
    remoteExitTimer = null;
    audio?.dispose();
    audio = null;
    if (rootEl?.parentNode) rootEl.parentNode.removeChild(rootEl);
    rootEl = null;
    canvas = null;
    ctx2d = null;
    desktopCfg = null;
    if (styleOwned) {
      document.getElementById(STYLE_ID)?.remove();
      styleOwned = false;
    }
  }

  function updateDesktopAppearance(
    hostApp: VisitCatAppearance | null,
    peerApp: VisitCatAppearance | null,
  ): void {
    if (!desktopCfg || !mounted) return;
    desktopCfg = {
      ...desktopCfg,
      hostAppearance: hostApp,
      peerAppearance: peerApp,
    };
    renderAvatars();
  }

  function syncAudioSettings(): void {
    // Audio callbacks read live settings dynamically via isSoundMuted / getSoundVolume
  }

  return {
    mount,
    unmount,
    handleRemoteRelay,
    updateDesktopAppearance,
    syncAudioSettings,
  };
}

export const __gomokuTestHelpers = {
  BOARD_SIZE,
  EMPTY,
  BLACK,
  WHITE,
  createBoard,
  buildBoardFromMoves,
  checkWinAt,
  checkRenjuForbidden,
  detectThreat,
  chooseDemoAiMove,
  formatCoord,
  sanitizeStateMoves,
  getQuickEmoteById,
};
