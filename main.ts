// Rubik's Cube solver for make.fun rubiks-cube-solver-01-run-20261206.
//
// Herbert Kociemba's two-phase algorithm, implemented from scratch in plain
// JavaScript (no dependencies): phase 1 reaches the subgroup <U, D, R2, F2, L2,
// B2> (all corners and edges oriented, the four E-slice edges in the E-slice),
// phase 2 solves inside that subgroup. The search is iterative deepening with
// pruning tables built once at startup by breadth-first search, and it keeps
// searching for shorter solutions until a fixed node budget is spent, so the
// first solution found (about 21 moves) is usually shortened to about 19-20.
//
// Determinism: the search counts nodes, never the clock; there is no
// randomness, no Date, no environment-dependent order (every loop runs over
// fixed arrays in fixed order). Two executions on the same set write the same
// bytes. The node budget is a constant; on a slower machine the run is slower
// but the answers are identical.
//
// Layout: /input/<id>/cube.txt holds a 54-letter facelet string (Kociemba's
// order, faces U R F D L B); this program writes /output/<id>/solution.txt, a
// move string in the half-turn metric, one move per token. Local run:
//   MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- the cube

const FACES = 'URFDLB';

// The six face turns, as cubie permutations and orientation changes. A move is
// a face letter for a clockwise quarter turn as seen looking at that face.
// cp[i] is the corner that moves into position i, co[i] the twist it gains;
// ep/eo the same for the edges. Corners URF UFL ULB UBR DFR DLF DBL DRB,
// edges UR UF UL UB DR DF DL DB FR FL BL BR.
const MOVES = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

// Move numbers: face * 3 + power, power 0 a quarter turn, 1 a half turn,
// 2 a counter-clockwise quarter turn. Phase 2's moves: U U2 U' R2 F2 D D2 D'
// L2 B2 (quarter turns of U and D, half turns of the rest).
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_MOVES2 = new Uint8Array(18);
const P2IDX = new Int8Array(18).fill(-1);
for (let k = 0; k < MOVES2.length; k++) { IN_MOVES2[MOVES2[k]] = 1; P2IDX[MOVES2[k]] = k; }

const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// A cubie state: cp/co over the 8 corners, ep/eo over the 12 edges.
const freshState = () => ({
  cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
  ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
});

// Applies one clockwise quarter turn of face f to the state, in place.
function turnFace(st, f) {
  const mv = MOVES[f];
  const cp = new Array(8); const co = new Array(8);
  const ep = new Array(12); const eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[i] = st.cp[mv.cp[i]]; co[i] = (st.co[mv.cp[i]] + mv.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = st.ep[mv.ep[i]]; eo[i] = (st.eo[mv.ep[i]] + mv.eo[i]) % 2; }
  st.cp = cp; st.co = co; st.ep = ep; st.eo = eo;
}

// ---------------------------------------------------------------- facelets

// Facelet numbers 1..9 per face, as the face is seen from outside with U up
// for R, F, L and B, F at the bottom of U's picture and at the top of D's.
// The solved cube reads UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB.
const at = (face, n) => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [at('U', 9), at('R', 1), at('F', 3)], [at('U', 7), at('F', 1), at('L', 3)],
  [at('U', 1), at('L', 1), at('B', 3)], [at('U', 3), at('B', 1), at('R', 3)],
  [at('D', 3), at('F', 9), at('R', 7)], [at('D', 1), at('L', 9), at('F', 7)],
  [at('D', 7), at('B', 9), at('L', 7)], [at('D', 9), at('R', 9), at('B', 7)],
];
const EDGE_FACELET = [
  [at('U', 6), at('R', 2)], [at('U', 8), at('F', 2)], [at('U', 4), at('L', 2)], [at('U', 2), at('B', 2)],
  [at('D', 6), at('R', 8)], [at('D', 2), at('F', 8)], [at('D', 4), at('L', 8)], [at('D', 8), at('B', 8)],
  [at('F', 6), at('R', 4)], [at('F', 4), at('L', 6)], [at('B', 6), at('L', 4)], [at('B', 4), at('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// The cubie state a 54-letter facelet string names, or null when it names
// none a cube can be in.
function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const st = freshState();
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const a = s[CORNER_FACELET[i][ori]];
    const b = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const c = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === a && cc[1] === b && cc[2] === c);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    st.cp[i] = j;
    st.co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    st.ep[i] = j;
    st.eo[i] = o;
  }
  return st;
}

// ---------------------------------------------------------------- combinatorics

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320, 362880, 3628800, 39916800, 479001600];
const Cnk = (n, k) => {
  if (k < 0 || k > n) return 0;
  if (k === 0 || k === n) return 1;
  if (k > n - k) k = n - k;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
};

// The index of a set of k pieces among n positions: a combination part (which
// positions hold the set, positions ascending, a = sum of C(p_j, j+1)) times
// k! plus a permutation part (the order of the pieces in those positions, as
// a Lehmer code against the pieces in their natural order).
function permIndexOf(perm, pieces, n) {
  const k = pieces.length;
  const pos = [];
  const seq = [];
  for (let j = 0; j < n; j++) {
    if (pieces.includes(perm[j])) { pos.push(j); seq.push(perm[j]); }
  }
  let a = 0;
  for (let j = 0; j < k; j++) a += Cnk(pos[j], j + 1);
  const rem = pieces.slice();
  let b = 0;
  for (let j = 0; j < k; j++) {
    const d = rem.indexOf(seq[j]);
    b += d * FACT[k - 1 - j];
    rem.splice(d, 1);
  }
  return a * FACT[k] + b;
}

// The inverse: writes the pieces into perm at the positions the index names;
// every other position gets -1.
function permIndexSet(perm, pieces, index, n) {
  const k = pieces.length;
  const b = index % FACT[k];
  let a = (index / FACT[k]) | 0;
  const pos = new Array(k);
  for (let j = k - 1; j >= 0; j--) {
    let p = j;
    while (Cnk(p + 1, j + 1) <= a) p++;
    pos[j] = p;
    a -= Cnk(p, j + 1);
  }
  const rem = pieces.slice();
  let bb = b;
  for (let j = 0; j < n; j++) perm[j] = -1;
  for (let j = 0; j < k; j++) {
    const d = (bb / FACT[k - 1 - j]) | 0;
    bb %= FACT[k - 1 - j];
    perm[pos[j]] = rem[d];
    rem.splice(d, 1);
  }
}

// ---------------------------------------------------------------- coordinates

// Corner orientation as a base-3 number over the first seven corners (the
// eighth follows from the twist sum). Edge orientation as a base-2 number over
// the first eleven edges.
const twistOf = (co) => { let v = 0; for (let i = 0; i < 7; i++) v = 3 * v + co[i]; return v; };
function twistSet(co, v) {
  let s = 0;
  for (let i = 6; i >= 0; i--) { co[i] = v % 3; s += co[i]; v = (v / 3) | 0; }
  co[7] = (3 - (s % 3)) % 3;
}
const flipOf = (eo) => { let v = 0; for (let i = 0; i < 11; i++) v = 2 * v + eo[i]; return v; };
function flipSet(eo, v) {
  let s = 0;
  for (let i = 10; i >= 0; i--) { eo[i] = v % 2; s += eo[i]; v = (v / 2) | 0; }
  eo[11] = s % 2;
}

// The E-slice edges FR FL BL BR (8..11) among the twelve edge positions:
// value = slice * 24 + slicePerm, slice the combination index of the four
// positions (0..494), slicePerm their order (0..23). In the subgroup the four
// sit in positions 8..11, whose combination index is 494, so a subgroup
// state's value is 494 * 24 + slicePerm = 11856 + slicePerm.
const FRTOBR_PIECES = [8, 9, 10, 11];
const frtobrOf = (ep) => permIndexOf(ep, FRTOBR_PIECES, 12);
const frtobrSet = (ep, v) => permIndexSet(ep, FRTOBR_PIECES, v, 12);
const G1_FRTOBR = 494 * 24; // 11856, the subgroup's base value

// Corners URF..DLF (0..5) among the eight corner positions.
const URF_PIECES = [0, 1, 2, 3, 4, 5];
const urftodlfOf = (cp) => permIndexOf(cp, URF_PIECES, 8);
const urftodlfSet = (cp, v) => permIndexSet(cp, URF_PIECES, v, 8);

// Edges UR..DF (0..5) among the eight U/D positions: only defined on
// subgroup states, where those six edges all sit in positions 0..7.
function urtodfOf(ep) {
  const pos = [];
  const seq = [];
  for (let j = 0; j < 8; j++) if (ep[j] >= 0 && ep[j] <= 5) { pos.push(j); seq.push(ep[j]); }
  let a = 0;
  for (let j = 0; j < 6; j++) a += Cnk(pos[j], j + 1);
  const rem = [0, 1, 2, 3, 4, 5];
  let b = 0;
  for (let j = 0; j < 6; j++) {
    const d = rem.indexOf(seq[j]);
    b += d * FACT[5 - j];
    rem.splice(d, 1);
  }
  return a * 720 + b;
}
function urtodfSet(ep, v) {
  const b = v % 720;
  let a = (v / 720) | 0;
  const pos = new Array(6);
  for (let j = 5; j >= 0; j--) {
    let p = j;
    while (Cnk(p + 1, j + 1) <= a) p++;
    pos[j] = p;
    a -= Cnk(p, j + 1);
  }
  const rem = [0, 1, 2, 3, 4, 5];
  let bb = b;
  for (let j = 0; j < 12; j++) ep[j] = -1;
  for (let j = 0; j < 6; j++) {
    const d = (bb / FACT[5 - j]) | 0;
    bb %= FACT[5 - j];
    ep[pos[j]] = rem[d];
    rem.splice(d, 1);
  }
}

// Edges UR UF UL (0..2) and UB DR DF (3..5) among the twelve positions.
const URTOUL_PIECES = [0, 1, 2];
const UBTOF_PIECES = [3, 4, 5];
const urtoulOf = (ep) => permIndexOf(ep, URTOUL_PIECES, 12);
const urtoulSet = (ep, v) => permIndexSet(ep, URTOUL_PIECES, v, 12);
const ubtodfOf = (ep) => permIndexOf(ep, UBTOF_PIECES, 12);
const ubtodfSet = (ep, v) => permIndexSet(ep, UBTOF_PIECES, v, 12);

// The corner permutation's parity (0 even, 1 odd).
const parityOf = (cp) => {
  let s = 0;
  for (let i = 1; i < 8; i++) for (let j = 0; j < i; j++) if (cp[j] > cp[i]) s++;
  return s % 2;
};

// ---------------------------------------------------------------- tables

const N_TWIST = 2187;
const N_FLIP = 2048;
const N_SLICE = 495;
const N_FRTOBR = 11880;
const N_URFTODLF = 20160;
const N_URTODF = 20160;
const N_URTOUL = 1320;
const N_UBTODF = 1320;

const T = {};

// A move table for one coordinate: table[i * 18 + m] is the coordinate after
// move m (face * 3 + power) from a state whose coordinate is i. Built by
// setting the coordinate on a solved cube, turning, and reading it back.
function moveTable(get, set, size, moves) {
  const tab = new Int32Array(size * 18);
  const st = freshState();
  for (let i = 0; i < size; i++) {
    set(st, i);
    for (let f = 0; f < 6; f++) {
      for (let p = 0; p < 3; p++) {
        turnFace(st, f);
        if (moves.includes(f * 3 + p)) tab[i * 18 + f * 3 + p] = get(st);
      }
      turnFace(st, f); // fourth turn restores the state
    }
  }
  return tab;
}

// Breadth-first distances to a root state over a coordinate graph. next(i, m)
// is the neighbour of i under move m; moves is the move list to expand. The
// root is the solved state's index in the table's coordinates: for the phase-1
// tables the solved slice is 494 (the four E-slice edges sit in positions
// 8..11, whose combination index is 494), not 0, so the search starts there.
function pruningTable(size, moves, next, start = 0) {
  const tab = new Uint8Array(size).fill(255);
  tab[start] = 0;
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  queue[tail++] = start;
  while (head < tail) {
    const i = queue[head++];
    const d = tab[i] + 1;
    for (let k = 0; k < moves.length; k++) {
      const j = next(i, moves[k]);
      if (tab[j] === 255) { tab[j] = d; queue[tail++] = j; }
    }
  }
  return tab;
}

function initTables() {
  if (T.ready) return;
  const all18 = Array.from({ length: 18 }, (_, m) => m);
  T.twist = moveTable((st) => twistOf(st.co), (st, v) => twistSet(st.co, v), N_TWIST, all18);
  T.flip = moveTable((st) => flipOf(st.eo), (st, v) => flipSet(st.eo, v), N_FLIP, all18);
  T.frtobr = moveTable((st) => frtobrOf(st.ep), (st, v) => frtobrSet(st.ep, v), N_FRTOBR, all18);
  T.urftodlf = moveTable((st) => urftodlfOf(st.cp), (st, v) => urftodlfSet(st.cp, v), N_URFTODLF, all18);
  T.urtoul = moveTable((st) => urtoulOf(st.ep), (st, v) => urtoulSet(st.ep, v), N_URTOUL, all18);
  T.ubtodf = moveTable((st) => ubtodfOf(st.ep), (st, v) => ubtodfSet(st.ep, v), N_UBTODF, all18);
  // Edges UR..DF inside the subgroup: only the ten subgroup moves are ever
  // applied to it, so only those ten columns are built.
  T.urtodf = new Int32Array(N_URTODF * 10);
  {
    const st = freshState();
    for (let i = 0; i < N_URTODF; i++) {
      urtodfSet(st.ep, i);
      for (let k = 0; k < MOVES2.length; k++) {
        const m = MOVES2[k];
        const f = (m / 3) | 0;
        for (let p = 0; p <= m % 3; p++) turnFace(st, f);
        T.urtodf[i * 10 + k] = urtodfOf(st.ep);
        for (let p = m % 3; p < 3; p++) turnFace(st, f); // restore
      }
    }
  }
  // Phase 1's pruning: the distance of (slice, twist) and of (slice, flip).
  // A move changes the slice combination independently of the order inside
  // it, so the representative with slicePerm 0 stands for the whole slice.
  // The solved slice is 494, so both searches start there, not at 0.
  const SLICE_SOLVED = N_SLICE - 1;
  T.sliceTwist = pruningTable(N_SLICE * N_TWIST, all18, (i, m) => {
    const slice = i % N_SLICE;
    const twist = (i / N_SLICE) | 0;
    const ns = ((T.frtobr[(slice * 24) * 18 + m] / 24) | 0);
    return T.twist[twist * 18 + m] * N_SLICE + ns;
  }, SLICE_SOLVED);
  T.sliceFlip = pruningTable(N_SLICE * N_FLIP, all18, (i, m) => {
    const slice = i % N_SLICE;
    const flip = (i / N_SLICE) | 0;
    const ns = ((T.frtobr[(slice * 24) * 18 + m] / 24) | 0);
    return T.flip[flip * 18 + m] * N_SLICE + ns;
  }, SLICE_SOLVED);
  // Phase 2's pruning: the distance of (slicePerm, corner permutation,
  // parity) and of (slicePerm, edge permutation, parity). Inside the subgroup
  // the E-slice value is 11856 + slicePerm, and subgroup moves keep it there.
  // A quarter turn is an odd permutation of the corners, a half turn even,
  // so the parity flips exactly when the move is not a half turn.
  T.sliceUrfParity = pruningTable(24 * N_URFTODLF * 2, MOVES2, (i, m) => {
    const parity = i % 2;
    const slicePerm = ((i / 2) | 0) % 24;
    const c = ((i / 2 / 24) | 0);
    const nc = T.urftodlf[c * 18 + m];
    const nf = T.frtobr[(G1_FRTOBR + slicePerm) * 18 + m] - G1_FRTOBR;
    return (nc * 24 + nf) * 2 + (parity ^ ((m % 3 === 1) ? 0 : 1));
  });
  // The edge table uses the ten-column move table, indexed by the move's
  // place in MOVES2.
  T.sliceUrdParity = pruningTable(24 * N_URTODF * 2, MOVES2, (i, m) => {
    const parity = i % 2;
    const slicePerm = ((i / 2) | 0) % 24;
    const c = ((i / 2 / 24) | 0);
    const nc = T.urtodf[c * 10 + P2IDX[m]];
    const nf = T.frtobr[(G1_FRTOBR + slicePerm) * 18 + m] - G1_FRTOBR;
    return (nc * 24 + nf) * 2 + (parity ^ ((m % 3 === 1) ? 0 : 1));
  });
  // Merging URtoUL and UBtoDF into URtoDF: in the subgroup the six edges
  // UR..DF all sit in positions 0..7, so their two halves (0..2 and 3..5)
  // together name the whole coordinate. Pairs that clash, or that put an
  // edge outside positions 0..7, merge to -1 and are never used.
  T.merge = new Int32Array(336 * 336);
  {
    const a = freshState();
    const b = freshState();
    for (let x = 0; x < 336; x++) {
      for (let y = 0; y < 336; y++) {
        urtoulSet(a.ep, x);
        ubtodfSet(b.ep, y);
        let bad = false;
        for (let j = 0; j < 8; j++) {
          if (a.ep[j] !== -1) {
            if (b.ep[j] !== -1) { bad = true; break; }
            b.ep[j] = a.ep[j];
          }
        }
        T.merge[x * 336 + y] = bad ? -1 : urtodfOf(b.ep);
      }
    }
  }
  T.ready = true;
}

// ---------------------------------------------------------------- the search

// Search nodes allowed per cube per direction: a count, never the clock, so
// the run is deterministic. About 15M nodes is roughly half a second a cube
// here; each cube is searched in both directions (below), so the whole set
// costs about twice that.
const NODES_PER_CUBE = 20000000;
const MAX_LENGTH = 22;

// The inverse of a cubie state: the state the inverse move sequence leaves.
// Corner twists negate, edge flips stay (flipping is its own inverse).
function invertState(st) {
  const inv = freshState();
  for (let i = 0; i < 8; i++) { inv.cp[st.cp[i]] = i; inv.co[st.cp[i]] = (3 - st.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { inv.ep[st.ep[i]] = i; inv.eo[st.ep[i]] = st.eo[i]; }
  return inv;
}

// The inverse of one move: same face, quarter turns swap direction, a half
// turn is its own inverse.
const invertMove = (m) => { const f = (m / 3) | 0; const p = m % 3; return f * 3 + (p === 1 ? 1 : 2 - p); };

function searchCube(st) {
  initTables();
  const flip0 = flipOf(st.eo);
  const twist0 = twistOf(st.co);
  const frtobr0 = frtobrOf(st.ep);
  const slice0 = (frtobr0 / 24) | 0;
  const parity0 = parityOf(st.cp);
  const urftodlf0 = urftodlfOf(st.cp);
  const urtoul0 = urtoulOf(st.ep);
  const ubtodf0 = ubtodfOf(st.ep);

  const path = new Int8Array(40);
  let best = null;
  let bestLen = MAX_LENGTH + 1;
  let spent = 0;
  let stop = false;

  const dist1 = (flip, twist, slice) => {
    const a = T.sliceFlip[flip * N_SLICE + slice];
    const b = T.sliceTwist[twist * N_SLICE + slice];
    return a > b ? a : b;
  };
  const dist2 = (urtodf, urftodlf, slicePerm, parity) => {
    const a = T.sliceUrdParity[(urtodf * 24 + slicePerm) * 2 + parity];
    const b = T.sliceUrfParity[(urftodlf * 24 + slicePerm) * 2 + parity];
    return a > b ? a : b;
  };

  function phase2(depth, togo, urtodf, urftodlf, frtobr, parity, lastFace) {
    if (++spent > NODES_PER_CUBE) { stop = true; return false; }
    const slicePerm = frtobr % 24;
    if (togo === 0) return dist2(urtodf, urftodlf, slicePerm, parity) === 0;
    if (dist2(urtodf, urftodlf, slicePerm, parity) > togo) return false;
    for (let k = 0; k < MOVES2.length; k++) {
      const m = MOVES2[k];
      const f = (m / 3) | 0;
      // No face twice running; opposite faces only in the order U D, R L, F B.
      if (lastFace !== 6 && (f === lastFace || f === lastFace - 3)) continue;
      path[depth] = m;
      if (phase2(depth + 1, togo - 1, T.urtodf[urtodf * 10 + k], T.urftodlf[urftodlf * 18 + m],
        T.frtobr[frtobr * 18 + m], parity ^ ((m % 3 === 1) ? 0 : 1), f)) return true;
      if (stop) return false;
    }
    return false;
  }

  function startPhase2(d1) {
    let urftodlf = urftodlf0;
    let frtobr = frtobr0;
    let parity = parity0;
    let urtoul = urtoul0;
    let ubtodf = ubtodf0;
    for (let i = 0; i < d1; i++) {
      const m = path[i];
      urftodlf = T.urftodlf[urftodlf * 18 + m];
      frtobr = T.frtobr[frtobr * 18 + m];
      parity ^= (m % 3 === 1) ? 0 : 1;
      urtoul = T.urtoul[urtoul * 18 + m];
      ubtodf = T.ubtodf[ubtodf * 18 + m];
    }
    const urtodf = T.merge[urtoul * 336 + ubtodf];
    const lastFace = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    const d2min = dist2(urtodf, urftodlf, frtobr % 24, parity);
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      if (phase2(d1, d2, urtodf, urftodlf, frtobr, parity, lastFace)) {
        best = Array.from(path.subarray(0, d1 + d2));
        bestLen = d1 + d2;
        return;
      }
      if (stop) return;
    }
  }

  function phase1(depth, togo, flip, twist, slice, lastFace) {
    if (++spent > NODES_PER_CUBE) { stop = true; return; }
    if (togo === 0) {
      // A phase-1 solution whose last move is itself a subgroup move is the
      // same solution with a shorter phase 1; skip it here, it is found there.
      if (dist1(flip, twist, slice) === 0 && (depth === 0 || !IN_MOVES2[path[depth - 1]])) startPhase2(depth);
      return;
    }
    if (dist1(flip, twist, slice) > togo) return;
    for (let m = 0; m < 18; m++) {
      const f = (m / 3) | 0;
      if (lastFace !== 6 && (f === lastFace || f === lastFace - 3)) continue;
      path[depth] = m;
      phase1(depth + 1, togo - 1, T.flip[flip * 18 + m], T.twist[twist * 18 + m],
        (T.frtobr[(slice * 24) * 18 + m] / 24) | 0, f);
      if (stop) return;
    }
  }

  // Phase 1 needs at most 12 moves; deeper phase-1 prefixes only repeat a
  // subgroup state a shorter prefix already reaches.
  for (let d1 = 0; d1 <= 12 && d1 < bestLen && !stop; d1++) {
    phase1(0, d1, flip0, twist0, slice0, 6);
  }
  return best;
}

// The shortest solution the search finds for a cube, searching the cube and
// its inverse and taking the shorter of the two: the two searches walk
// different trees, so one often finds a move the other misses. A solution for
// the inverse, inverted move by move and reversed, solves the cube itself.
// On a tie the forward solution wins, so the choice is deterministic.
function solveCube(st) {
  const fwd = searchCube(st);
  const inv = searchCube(invertState(st));
  if (inv === null) return fwd;
  const back = inv.map(invertMove).reverse();
  if (fwd === null) return back;
  return back.length < fwd.length ? back : fwd;
}

// ---------------------------------------------------------------- driver

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const st = fromFacelets(readFileSync(join(I, id, 'cube.txt'), 'utf8').trim());
  if (st === null) throw new Error(`${id}/cube.txt names no cube`);
  const moves = solveCube(st);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), (moves ?? []).map(moveName).join(' ') + '\n');
}
