// Rubik's Cube solver v2 for make.fun's rubiks-cube-solver-01.
//
// Method: Kociemba's two-phase search, run not once but on several
// views of the same cube, in the spirit of the cube20 twophase
// solver. The phase-1 subgroup is tied to the U/D axis, and which
// physical axis plays that role changes the split of the solution
// between the phases, so the cube is conjugated by the six rotations
// that put each face on top in turn and every view is solved; the
// inverse cube is solved as a seventh view. The shortest mapped-back
// solution wins. The first view gets a generous node budget, later
// views only hunt for something strictly shorter than the best so
// far, with small budgets of their own.
//
// Everything is computed at startup: the repository ships no tables.
// Coordinate move tables come from decoding each coordinate or from
// breadth-first walks over representative cubie states, and the four
// pruning tables are breadth-first distances over coordinate pairs.
// All search limits are node counts, never the clock, so two runs on
// the same set answer byte for byte alike.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";

// ------------------------------------------------------------------
// Cubie model: corners URF UFL ULB UBR DFR DLF DBL DRB, edges
// UR UF UL UB DR DF DL DB FR FL BL BR (the kit's cube.mjs, MIT).
// A state lists, per position, the cubie sitting there and its
// orientation; a move is itself a state, applied by composition.
// ------------------------------------------------------------------
const FACE_NAMES = "URFDLB";
const QUARTER = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];
const IDENTITY = { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
// compose(a, b): the state reached by doing b's rearrangement in a's
// frame — the one operation every part of this file is built on.
function compose(a, b) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { const s = b.cp[i]; cp[i] = a.cp[s]; co[i] = (a.co[s] + b.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { const s = b.ep[i]; ep[i] = a.ep[s]; eo[i] = (a.eo[s] + b.eo[i]) & 1; }
  return { cp, co, ep, eo };
}
function invertState(s) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) cp[s.cp[i]] = i;
  for (let i = 0; i < 8; i++) co[i] = (3 - s.co[cp[i]]) % 3;
  for (let i = 0; i < 12; i++) ep[s.ep[i]] = i;
  for (let i = 0; i < 12; i++) eo[i] = s.eo[ep[i]];
  return { cp, co, ep, eo };
}
// MOVES[m], m = face * 3 + (power - 1): quarter, half, counter-quarter.
const MOVES = [];
for (let f = 0; f < 6; f++) {
  let acc = IDENTITY;
  for (let p = 0; p < 3; p++) { acc = compose(acc, QUARTER[f]); MOVES.push(acc); }
}
const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 16, 7]; // U U2 U' D D2 D' R2 F2 B2 L2

// ------------------------------------------------------------------
// Coordinates. twist: orientation of the first 7 corners (the 8th
// follows from the invariant). flip: orientation of the first 11
// edges. slice: which 4 of the 12 edge positions hold slice edges.
// Phase 2 also uses the corner permutation, the permutation of the
// eight U/D edges, and the permutation of the slice edges in place.
// ------------------------------------------------------------------
const FACTORIAL = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
function rankPerm(p, n) {
  let x = 0;
  for (let i = 0; i < n - 1; i++) { let c = 0; for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++; x += c * FACTORIAL[n - 1 - i]; }
  return x;
}
function twistOf(co) { let x = 0; for (let i = 0; i < 7; i++) x = x * 3 + co[i]; return x; }
function flipOf(eo) { let x = 0; for (let i = 0; i < 11; i++) x = x * 2 + eo[i]; return x; }
const CHOOSE = [];
for (let n = 0; n <= 12; n++) { CHOOSE.push([]); for (let k = 0; k <= 4; k++) CHOOSE[n].push(k === 0 ? 1 : n === 0 ? 0 : CHOOSE[n - 1][k - 1] + CHOOSE[n - 1][k]); }
function sliceOf(ep) { let x = 0, k = 4; for (let i = 11; i >= 0 && k > 0; i--) if (ep[i] >= 8) { x += CHOOSE[i][k]; k--; } return x; }
const SLICE_HOME = 494; // sliceOf of the solved cube
function udPermOf(ep) { return rankPerm(ep.slice(0, 8), 8); }
function slicePermOf(ep) { return rankPerm([ep[8] - 8, ep[9] - 8, ep[10] - 8, ep[11] - 8], 4); }

// ------------------------------------------------------------------
// Coordinate move tables. twistMove / flipMove decode the coordinate
// (the dropped orientation is rebuilt from the invariant) and apply
// each move to the orientations directly. The permutation-like
// coordinates are walked breadth-first over representative cubie
// states instead: a coordinate's successor under a move depends only
// on the coordinate, so the first representative met fixes its row.
// ------------------------------------------------------------------
function orientationTable(size, decode, applyOrientation, indexOf) {
  const table = new Array(size);
  for (let x = 0; x < size; x++) {
    const ori = decode(x);
    table[x] = MOVES.map((mv) => indexOf(applyOrientation(ori, mv)));
  }
  return table;
}
const twistMove = orientationTable(2187,
  (x) => { const co = new Array(8).fill(0); let v = x, sum = 0; for (let i = 6; i >= 0; i--) { co[i] = v % 3; v = (v / 3) | 0; sum += co[i]; } co[7] = (3 - (sum % 3)) % 3; return co; },
  (co, mv) => { const o = new Array(8); for (let i = 0; i < 8; i++) o[i] = (co[mv.cp[i]] + mv.co[i]) % 3; return o; },
  twistOf);
const flipMove = orientationTable(2048,
  (x) => { const eo = new Array(12).fill(0); let sum = 0; for (let i = 0; i < 11; i++) { eo[i] = (x >> (10 - i)) & 1; sum += eo[i]; } eo[11] = sum & 1; return eo; },
  (eo, mv) => { const o = new Array(12); for (let i = 0; i < 12; i++) o[i] = (eo[mv.ep[i]] + mv.eo[i]) & 1; return o; },
  flipOf);
function walkTable(size, start, indexOf, project, moveNums) {
  const table = new Array(size);
  const seen = new Uint8Array(size);
  const queue = [start];
  seen[indexOf(start)] = 1;
  while (queue.length) {
    const st = queue.pop();
    const row = new Int32Array(moveNums.length);
    for (let k = 0; k < moveNums.length; k++) {
      const ns = project(st, MOVES[moveNums[k]]);
      const nx = indexOf(ns);
      row[k] = nx;
      if (!seen[nx]) { seen[nx] = 1; queue.push(ns); }
    }
    table[indexOf(st)] = row;
  }
  return table;
}
const ALL_MOVES = Array.from({ length: 18 }, (_, i) => i);
const projCp = (cp, mv) => { const o = new Array(8); for (let i = 0; i < 8; i++) o[i] = cp[mv.cp[i]]; return o; };
const projEp = (ep, mv) => { const o = new Array(12); for (let i = 0; i < 12; i++) o[i] = ep[mv.ep[i]]; return o; };
const sliceMove = walkTable(495, IDENTITY.ep, sliceOf, projEp, ALL_MOVES);
const cornerMove = walkTable(40320, IDENTITY.cp, (cp) => rankPerm(cp, 8), projCp, ALL_MOVES);
const udPermMoveP2 = walkTable(40320, IDENTITY.ep, udPermOf, projEp, PHASE2_MOVES);
const slicePermMoveP2 = walkTable(24, IDENTITY.ep, slicePermOf, projEp, PHASE2_MOVES);
const cornerMoveP2 = cornerMove.map((row) => PHASE2_MOVES.map((m) => row[m]));

// ------------------------------------------------------------------
// Pruning tables: exact breadth-first distances over pairs of
// coordinates. Phase 1 pairs the slice with twist and with flip;
// phase 2 pairs the slice permutation with the corner permutation
// and with the U/D edge permutation. The search heuristic is the max
// of the two tables of its phase, which never overestimates.
// ------------------------------------------------------------------
function bfsPairs(size, start, step) {
  const dist = new Int16Array(size).fill(-1);
  dist[start] = 0;
  let frontier = [start];
  while (frontier.length) {
    const next = [];
    for (const s of frontier) {
      const d = dist[s] + 1;
      for (const ns of step(s)) if (dist[ns] < 0) { dist[ns] = d; next.push(ns); }
    }
    frontier = next;
  }
  return dist;
}
const distSliceTwist = bfsPairs(495 * 2187, SLICE_HOME * 2187, (s) => {
  const sl = (s / 2187) | 0, tw = s % 2187, out = [];
  for (let m = 0; m < 18; m++) out.push(sliceMove[sl][m] * 2187 + twistMove[tw][m]);
  return out;
});
const distSliceFlip = bfsPairs(495 * 2048, SLICE_HOME * 2048, (s) => {
  const sl = (s / 2048) | 0, fl = s % 2048, out = [];
  for (let m = 0; m < 18; m++) out.push(sliceMove[sl][m] * 2048 + flipMove[fl][m]);
  return out;
});
const distCornerSlice = bfsPairs(40320 * 24, 0, (s) => {
  const cp = (s / 24) | 0, sp = s % 24, out = [];
  for (let k = 0; k < PHASE2_MOVES.length; k++) out.push(cornerMoveP2[cp][k] * 24 + slicePermMoveP2[sp][k]);
  return out;
});
const distEdgeSlice = bfsPairs(40320 * 24, 0, (s) => {
  const ep = (s / 24) | 0, sp = s % 24, out = [];
  for (let k = 0; k < PHASE2_MOVES.length; k++) out.push(udPermMoveP2[ep][k] * 24 + slicePermMoveP2[sp][k]);
  return out;
});

// ------------------------------------------------------------------
// Facelets. The instance files are 54-letter strings in Kociemba
// order (faces U R F D L B); the two tables below are the kit's,
// counted: 8 corner triples, 12 edge pairs.
// ------------------------------------------------------------------
const CORNER_FACELET = [[8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11], [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51]];
const EDGE_FACELET = [[5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25], [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14]];
const CORNER_HOME = ["URF", "UFL", "ULB", "UBR", "DFR", "DLF", "DBL", "DRB"];
const EDGE_HOME = ["UR", "UF", "UL", "UB", "DR", "DF", "DL", "DB", "FR", "FL", "BL", "BR"];
function fromFacelets(s) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== "U" && s[CORNER_FACELET[i][ori]] !== "D") ori++;
    const a = s[CORNER_FACELET[i][(ori + 1) % 3]], b = s[CORNER_FACELET[i][(ori + 2) % 3]];
    cp[i] = CORNER_HOME.findIndex((h) => h[0] === s[CORNER_FACELET[i][ori]] && h[1] === a && h[2] === b);
    co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]], b = s[EDGE_FACELET[i][1]];
    let j = EDGE_HOME.findIndex((h) => h[0] === a && h[1] === b), o = 0;
    if (j < 0) { j = EDGE_HOME.findIndex((h) => h[0] === b && h[1] === a); o = 1; }
    ep[i] = j; eo[i] = o;
  }
  return { cp, co, ep, eo };
}

// ------------------------------------------------------------------
// Whole-cube rotations, built geometrically. Each facelet gets a 3D
// position and an outward normal from the layout rules of the
// Kociemba order (row 0 of U is the back row, of D the front row,
// and so on — the same conventions the tables above encode). A
// rotation is a signed permutation matrix; applying it to every
// facelet of the solved string and reading the result back through
// fromFacelets gives the rotation as a cubie state. A cube is
// conjugated as T^-1 C T; the moves of a solution found in that
// frame are carried back by the inverse of the face map the matrix
// induces on the six face normals (both directions were checked
// against the kit's model in this session's tests).
// ------------------------------------------------------------------
const FACE_NORMAL = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];
const FACELET_POS = [], FACELET_NORMAL = [];
for (let f = 0; f < 6; f++) {
  for (let row = 0; row < 3; row++) for (let col = 0; col < 3; col++) {
    let p;
    if (f === 0) p = [col - 1, 1, row - 1];
    else if (f === 1) p = [1, 1 - row, 1 - col];
    else if (f === 2) p = [col - 1, 1 - row, 1];
    else if (f === 3) p = [col - 1, -1, 1 - row];
    else if (f === 4) p = [-1, 1 - row, col - 1];
    else p = [1 - col, 1 - row, -1];
    FACELET_POS.push(p);
    FACELET_NORMAL.push(FACE_NORMAL[f]);
  }
}
const FACELET_INDEX = new Map();
FACELET_POS.forEach((p, i) => FACELET_INDEX.set(p.join(",") + "|" + FACELET_NORMAL[i].join(","), i));
function applyMatrix(M, v) {
  return [
    v[0] * M[0][0] + v[1] * M[1][0] + v[2] * M[2][0],
    v[0] * M[0][1] + v[1] * M[1][1] + v[2] * M[2][1],
    v[0] * M[0][2] + v[1] * M[1][2] + v[2] * M[2][2],
  ];
}
// Each rotation is given by the images of the x, y and z axes.
const ROTATION_MATRICES = [
  [[1, 0, 0], [0, 1, 0], [0, 0, 1]],   // identity
  [[1, 0, 0], [0, 0, -1], [0, 1, 0]],  // F moves to U
  [[1, 0, 0], [0, 0, 1], [0, -1, 0]],  // B moves to U
  [[0, 1, 0], [-1, 0, 0], [0, 0, 1]],  // R moves to U
  [[0, -1, 0], [1, 0, 0], [0, 0, 1]],  // L moves to U
  [[1, 0, 0], [0, -1, 0], [0, 0, -1]], // D moves to U
];
const SOLVED_STRING = "UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB";
function rotatedString(s, M) {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) {
    const p = applyMatrix(M, FACELET_POS[i]), n = applyMatrix(M, FACELET_NORMAL[i]);
    out[FACELET_INDEX.get(p.join(",") + "|" + n.join(","))] = s[i];
  }
  return out.join("");
}
const ROTATIONS = ROTATION_MATRICES.map((M) => {
  const state = fromFacelets(rotatedString(SOLVED_STRING, M));
  const faceMap = FACE_NORMAL.map((n) => {
    const img = applyMatrix(M, n);
    return FACE_NORMAL.findIndex((m) => m[0] === img[0] && m[1] === img[1] && m[2] === img[2]);
  });
  const faceMapInv = new Array(6);
  faceMap.forEach((v, i) => { faceMapInv[v] = i; });
  return { matrix: M, state, invState: invertState(state), faceMap, faceMapInv };
});
function conjugate(cube, rot) { return compose(compose(rot.invState, cube), rot.state); }
function mapMoveBack(m, faceMap) { return faceMap[(m / 3) | 0] * 3 + (m % 3); }
function invertSequence(seq) {
  // Reverse the order and flip each move's power: a quarter turn
  // (power index 0) trades places with a counter-quarter (index 2),
  // a half turn (index 1) is its own inverse.
  const out = [];
  for (let i = seq.length - 1; i >= 0; i--) out.push(((seq[i] / 3) | 0) * 3 + (2 - (seq[i] % 3)));
  return out;
}

// ------------------------------------------------------------------
// The two-phase search itself. Phase 1 is an IDA* enumeration over
// (twist, flip, slice): every path that reaches the subgroup is
// finished in phase 2, an IDA* over (corner perm, U/D edge perm,
// slice perm) restricted to the subgroup's ten moves. A solution is
// only interesting when it beats a caller-set limit, which is what
// lets later views run cheap: they prune against the best length
// already in hand. nodesLeft is the deterministic budget shared by
// both phases of one view's solve.
// ------------------------------------------------------------------
let nodesLeft = 0;
function bound1(tw, fl, sl) { return Math.max(distSliceTwist[sl * 2187 + tw], distSliceFlip[sl * 2048 + fl]); }
function bound2(cp, ep, sp) { return Math.max(distCornerSlice[cp * 24 + sp], distEdgeSlice[ep * 24 + sp]); }
function dfsPhase1(tw, fl, sl, depth, bound, lastFace, path, onPath) {
  const h = bound1(tw, fl, sl);
  if (depth + h > bound) return false;
  if (h === 0) { onPath(path.slice(0, depth)); return nodesLeft <= 0; }
  if (--nodesLeft < 0) return true;
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === lastFace) continue;
    if (lastFace >= 0 && face === (lastFace + 3) % 6 && face < lastFace) continue;
    path[depth] = m;
    if (dfsPhase1(twistMove[tw][m], flipMove[fl][m], sliceMove[sl][m], depth + 1, bound, face, path, onPath)) return true;
  }
  return false;
}
function dfsPhase2(cp, ep, sp, depth, bound, lastFace, path) {
  const h = bound2(cp, ep, sp);
  if (h === 0) return depth;
  if (depth + h > bound) return -(depth + h);
  if (--nodesLeft < 0) return -1;
  let minNext = Infinity;
  for (let k = 0; k < PHASE2_MOVES.length; k++) {
    const m = PHASE2_MOVES[k], face = (m / 3) | 0;
    if (face === lastFace) continue;
    if (lastFace >= 0 && ((lastFace === 0 && face === 3) || (lastFace === 3 && face === 0)) && face < lastFace) continue;
    path[depth] = m;
    const t = dfsPhase2(cornerMoveP2[cp][k], udPermMoveP2[ep][k], slicePermMoveP2[sp][k], depth + 1, bound, face, path);
    if (t >= 0) return t;
    if (t === -1) return -1;
    if (-t < minNext) minNext = -t;
  }
  return -minNext;
}
function solvePhase2(cube, maxLen) {
  const cp = rankPerm(cube.cp, 8), ep = udPermOf(cube.ep), sp = slicePermOf(cube.ep);
  const path = new Int32Array(24);
  for (let bound = bound2(cp, ep, sp); bound <= maxLen; ) {
    const t = dfsPhase2(cp, ep, sp, 0, bound, -1, path);
    if (t >= 0) return Array.from(path.slice(0, t));
    if (t === -1) return null;
    bound = -t;
  }
  return null;
}
function foldSeq(seq) {
  // Combine neighbouring turns of one face (powers add mod 4); the
  // only place a raw concatenation can shrink is a phase boundary.
  const out = [];
  for (const m of seq) {
    const last = out[out.length - 1];
    if (last !== undefined && ((last / 3) | 0) === ((m / 3) | 0)) {
      const p = ((last % 3) + 1 + (m % 3) + 1) % 4;
      out.pop();
      if (p !== 0) out.push(((last / 3) | 0) * 3 + (p - 1));
    } else out.push(m);
  }
  return out;
}
function solveTwoPhase(cube, nodeCap, limit) {
  nodesLeft = nodeCap;
  let best = null, bestLen = limit;
  const tw = twistOf(cube.co), fl = flipOf(cube.eo), sl = sliceOf(cube.ep);
  const path = new Int32Array(18);
  for (let d1 = bound1(tw, fl, sl); d1 <= 16 && nodesLeft > 0; d1++) {
    if (d1 >= bestLen) break;
    dfsPhase1(tw, fl, sl, 0, d1, -1, path, (p1) => {
      let mid = cube;
      for (const m of p1) mid = compose(mid, MOVES[m]);
      if (p1.length + bound2(rankPerm(mid.cp, 8), udPermOf(mid.ep), slicePermOf(mid.ep)) >= bestLen) return;
      const p2 = solvePhase2(mid, bestLen - p1.length);
      if (p2) {
        const total = foldSeq([...p1, ...p2]);
        if (total.length < bestLen) { best = total; bestLen = total.length; }
      }
    });
  }
  return best;
}

// ------------------------------------------------------------------
// One cube, several views. The identity view runs first with the big
// budget; the five other axis rotations and the inverse cube then
// run against the standing best length with small budgets, so a view
// only costs real time while it can still win.
// ------------------------------------------------------------------
const BUDGET_FIRST = 1500000;
const BUDGET_VIEW = 250000;
function solveCube(cube) {
  let best = solveTwoPhase(cube, BUDGET_FIRST, 99);
  if (!best) return null;
  const views = [];
  for (let r = 1; r < ROTATIONS.length; r++) {
    const rot = ROTATIONS[r];
    views.push({ cube: conjugate(cube, rot), back: (seq) => seq.map((m) => mapMoveBack(m, rot.faceMapInv)) });
  }
  views.push({ cube: invertState(cube), back: (seq) => invertSequence(seq) });
  for (const view of views) {
    if (best.length <= 15) break;
    const sol = solveTwoPhase(view.cube, BUDGET_VIEW, best.length);
    if (sol) {
      const mapped = foldSeq(view.back(sol));
      if (mapped.length < best.length) best = mapped;
    }
  }
  return best;
}
const moveName = (m) => FACE_NAMES[(m / 3) | 0] + ["", "2", "'"][m % 3];

function main() {
  const inDir = process.argv[2] || process.env.MAKEFUN_INPUT_DIR || "/input";
  const outDir = process.argv[3] || process.env.MAKEFUN_OUTPUT_DIR || "/output";
  for (let n = 1; n <= 10; n++) {
    const id = "i" + String(n).padStart(3, "0");
    const file = join(inDir, id, "cube.txt");
    if (!existsSync(file)) continue;
    const cube = fromFacelets(readFileSync(file, "utf8").trim());
    const sol = solveCube(cube) || [];
    mkdirSync(join(outDir, id), { recursive: true });
    writeFileSync(join(outDir, id, "solution.txt"), sol.map(moveName).join(" ") + "\n");
  }
}
if (process.argv[1] && process.argv[1].endsWith("main.ts")) main();

export {
  IDENTITY, MOVES, compose, invertState, fromFacelets, conjugate, ROTATIONS,
  FACELET_POS, FACELET_NORMAL, CORNER_FACELET, EDGE_FACELET,
  solveTwoPhase, solveCube, foldSeq, invertSequence, mapMoveBack, moveName,
};
