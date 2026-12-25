/*
 * ChordsEngine v2 — ядро режима «Только аккорды» для ChordBook.
 *
 * Модель «квадратов» (одна и та же для авто-анализа, ручной раскладки и AI):
 *   Square = { repeat: N, rows: [ { chords: ['Am','F'], repeat: n } ] }
 *   Квадрат — музыкальная фраза из одной или нескольких строк, играется N раз.
 *   Строка внутри квадрата может сама повторяться n раз (вложенный повтор).
 *
 * Запись раскладки блока (song.chordsOnlyLayout[bi]):
 *   { v: 2, squares: Square[], key: 'k2:припев#1', baseTranspose: 0, baseNotation: null }
 *   - key           — стабильный ключ блока (метка + номер её появления), чтобы
 *                     раскладка не «переезжала» на чужой блок при правке текста;
 *   - baseTranspose — в какой транспозиции записаны аккорды раскладки;
 *   - baseNotation  — 'sharp' | 'flat' | null (как введено).
 *   Нет вложенных массивов → Firestore сохраняет без обёрток.
 *
 * Все операции чистые (возвращают новые объекты) — это делает редактор
 * предсказуемым и покрываемым тестами.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ChordsEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ───────────────────────── CHORDS ─────────────────────────
  // Корень + любые валидные «хвосты»: m, maj7, m7b5, 7#9, sus4, add9, 6/9, dim, °, ø, +, (b9), /bass
  var CHORD_RE = /^[A-H](?:#|b)?(?:maj|min|dim|aug|sus|add|alt|M|m|\+|-|°|ø|o(?=\d|$)|\d{1,2}|[#b](?=\d)|\(|\)|,|\/(?=\d))*(?:\/[A-H](?:#|b)?)?$/;
  var NOTES_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  var NOTES_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
  var FLAT2SHARP = { Db: 'C#', Eb: 'D#', Fb: 'E', Gb: 'F#', Ab: 'G#', Bb: 'A#', Cb: 'B', 'E#': 'F', 'B#': 'C', H: 'B', Hb: 'A#', 'H#': 'C' };

  var KNOWN_BLOCK_WORDS = ['turnaround', 'turn', 'вставка', 
    'verse', 'chorus', 'bridge', 'intro', 'outro', 'interlude', 'solo', 'tag', 'hook', 'breakdown',
    'refrain', 'coda', 'ending', 'prechorus', 'pre-chorus', 'postchorus', 'post-chorus', 'instrumental',
    'куплет', 'припев', 'бридж', 'вступление', 'проигрыш', 'аутро', 'концовка', 'предприпев', 'пре-припев',
    'постприпев', 'пост-припев', 'вступ', 'мост', 'соло', 'повтор', 'тег', 'кода', 'запев', 'речитатив'
  ];

  function isChord(t) {
    if (t == null) return false;
    t = String(t).trim();
    if (!t || t.length > 14) return false;
    return CHORD_RE.test(t);
  }

  function isBlockLabel(text) {
    var t = String(text || '').trim();
    if (!t) return false;
    if (/^[×xхX*]\s*\d{1,2}$/.test(t) || /^\d{1,2}\s*[×xхX]$/.test(t)) return false; // «[х2]» — повтор, не метка
    var lower = t.toLowerCase();
    for (var i = 0; i < KNOWN_BLOCK_WORDS.length; i++) {
      if (lower.indexOf(KNOWN_BLOCK_WORDS[i]) === 0) return true;
    }
    if (isChord(t)) return false;
    if (/\s/.test(t)) return true;               // «Куплет 1», «Verse two»
    if (/[а-яё]/i.test(t)) return t.length >= 2;  // кириллица аккордом быть не может («Хор»)
    return t.length > 3;                          // «Хор», «Coda» (≤3 — скорее опечатка-аккорд)
  }

  function normalizeNote(n) { return FLAT2SHARP[n] || n; }

  function splitRoot(chord) {
    var m = /^([A-H](?:#|b)?)(.*)$/.exec(chord);
    return m ? { root: m[1], rest: m[2] } : null;
  }

  function transposeNote(root, semis, notation) {
    var idx = NOTES_SHARP.indexOf(normalizeNote(root));
    if (idx === -1) return root;
    if (!semis && !notation) return root;
    var n = ((idx + semis) % 12 + 12) % 12;
    var useFlat = notation === 'flat' || (!notation && root.length > 1 && root[1] === 'b' && semis === 0);
    return (useFlat ? NOTES_FLAT : NOTES_SHARP)[n];
  }

  function transposeChord(chord, semis, notation) {
    chord = String(chord);
    semis = semis | 0;
    if (!semis && !notation) return chord;
    var slash = chord.lastIndexOf('/');
    if (slash > 0 && /^[A-H](#|b)?$/.test(chord.slice(slash + 1))) {
      return transposeChord(chord.slice(0, slash), semis, notation) + '/' + transposeNote(chord.slice(slash + 1), semis, notation);
    }
    var p = splitRoot(chord);
    if (!p) return chord;
    return transposeNote(p.root, semis, notation) + p.rest;
  }

  // Ключ сравнения: энгармонизмы равны (A# == Bb, H == B), m == min.
  function chordKey(c) {
    var p = splitRoot(String(c).trim());
    if (!p) return String(c).trim();
    var rest = p.rest.replace(/^min/, 'm');
    var slash = rest.lastIndexOf('/');
    if (slash >= 0 && /^[A-H](#|b)?$/.test(rest.slice(slash + 1))) {
      rest = rest.slice(0, slash) + '/' + normalizeNote(rest.slice(slash + 1));
    }
    return normalizeNote(p.root) + rest;
  }
  function chordEq(a, b) { return chordKey(a) === chordKey(b); }

  // ─────────────────────── LINE PARSING ───────────────────────
  var LINE_REPEAT_RE = /^\(?\s*(?:[×xхX*]\s*(\d{1,2})|(\d{1,2})\s*(?:раз|раза|times|x|х|×))\s*\)?$/i;

  // Строка «Am F C G x4» / «| Am | F |» без скобок → «[Am] [F] [C] [G] x4».
  // null, если в строке есть хоть одно слово, не являющееся аккордом.
  var BARE_REP_RE = /(?:^|\s)\(?\s*(?:[×xхX*]\s*\d{1,2}|\d{1,2}\s*(?:раз|раза|x|х|×))\s*\)?\s*$/i;
  function bareChordLine(line) {
    var t = String(line || '').trim();
    if (!t || t.indexOf('[') !== -1) return null;
    t = t.replace(/[|‖]/g, ' ').replace(/\s[-–—/]+(?=\s)/g, ' ').trim();
    var rep = '';
    var m = BARE_REP_RE.exec(t);
    if (m) { rep = ' ' + m[0].trim().replace(/[()]/g, ''); t = t.slice(0, m.index).trim(); }
    var toks = t.split(/\s+/).filter(Boolean);
    if (!toks.length || !toks.every(isChord)) return null;
    // Сохраняем колонки: «[» встаёт туда, где стоял аккорд, — по ним аккорд ставится над словом
    var src = String(line || '').replace(/[|‖]/g, ' ');
    var out = '', re = /\S+/g, mm, idx = 0;
    while ((mm = re.exec(src)) && idx < toks.length) {
      if (mm[0] !== toks[idx]) continue;
      // имя аккорда остаётся в своей колонке, «[» — на одну левее
      var col = Math.max(mm.index - 1, out.length + (out.length ? 1 : 0), 0);
      while (out.length < col) out += ' ';
      out += '[' + toks[idx] + ']';
      idx++;
    }
    // строка с тактовыми чертами — это схема, а не аккорды над словами: колонки не нужны
    if (idx < toks.length || /[|‖]/.test(String(line))) out = toks.map(function (c) { return '[' + c + ']'; }).join(' ');
    return out + rep;
  }
  // Метка блока без скобок: «Припев:», «1 куплет», «Verse 2:» → «Припев», «1 куплет», «Verse 2»
  var LABEL_WORDS_RE = new RegExp('^(?:\\d+\\s*[-.)]?\\s*)?(?:' + KNOWN_BLOCK_WORDS.map(function (w) { return w.replace(/-/g, '-?'); }).join('|') + ')(?:\\s*\\d+)?\\s*:?\\s*$', 'i');
  function bareLabelLine(line) {
    var t = String(line || '').trim();
    if (!t || t.length > 30 || t.indexOf('[') !== -1 || !LABEL_WORDS_RE.test(t)) return null;
    t = t.replace(/:\s*$/, '').trim();
    return t.charAt(0).toUpperCase() + t.slice(1);
  }
  // Приводит текст песни к виду со скобками: аккордные строки и метки без скобок понимаются так же
  // «[CHORUS] (x2)», «[Bridge 1] x4», «Припев ×2:», «Verse 2 - 2x» → метка + повтор блока
  var LABEL_REP_RE = /^\s*(\[[^\]]+\]|[^\[\]]+?)\s*[:\-–—]?\s*(?:\(\s*)?(?:[x×хX]\s*(\d{1,2})|(\d{1,2})\s*[x×хX]|(\d{1,2})\s*раза?)(?:\s*\))?\s*:?\s*$/;
  function labelWithRepeat(l) {
    var m = LABEL_REP_RE.exec(String(l || ''));
    if (!m) return null;
    var n = parseInt(m[2] || m[3] || m[4], 10) || 1, lab;
    if (m[1].charAt(0) === '[') { lab = m[1].slice(1, -1).trim(); if (!isBlockLabel(lab)) return null; }
    else { lab = bareLabelLine(m[1]); if (!lab) return null; }
    return { label: lab, repeat: Math.max(1, Math.min(99, n)) };
  }
  // «%» в схеме — «повторить предыдущий такт»: «| C | % | G | % |» → «| C | C | G | G |».
  // state.bar — последний такт (аккорды), переходит на следующую строку той же части.
  function expandPercent(line, state) {
    var br = line.indexOf('[') !== -1;
    var chordsIn = function (t) {
      if (br) return parseLine(t).chords;
      return t.split(/\s+/).filter(isChord);
    };
    var words = br ? line.replace(/\[([^\]]+)\]/g, function (m, c) { return isChord(c.trim()) ? ' ' : m; })
                   : line.split(/\s+/).filter(function (t) { return !isChord(t.replace(/^\|+|\|+$/g, '')); }).join(' ');
    if (!barLine(words) || (!/[%|]/.test(line) && !br)) { state.bar = null; return line; }
    var show = function (list) { return list.map(function (c) { return br ? '[' + c + ']' : c; }).join(' '); };
    if (line.indexOf('|') !== -1) return line.split('|').map(function (part) {
      var cs = chordsIn(part);
      if (cs.length) { state.bar = cs; return part.replace(/%/g, function () { return show(cs.slice(-1)); }); }
      return state.bar ? part.replace(/%/g, function () { return show(state.bar); }) : part;
    }).join('|');
    return line.split(br ? /(\[[^\]]+\]|%)/ : /(\s+)/).map(function (t) {
      if (t === '%') return state.bar ? show(state.bar) : t;
      var cs = chordsIn(t); if (cs.length) state.bar = cs;
      return t;
    }).join('');
  }
  function normalizeLyrics(text) {
    var hasPercent = String(text || '').indexOf('%') !== -1, state = { bar: null };
    return String(text || '').replace(/\r/g, '').split('\n').map(function (l) {
      if (hasPercent && l.trim()) l = expandPercent(l, state);
      var lr = labelWithRepeat(l); if (lr) return '[' + lr.label + ']' + (lr.repeat > 1 ? '\n#repeat:' + lr.repeat : '');
      var bl = /^\s*\[([^\]]+)\]\s*:\s*$/.exec(l); if (bl && isBlockLabel(bl[1])) return '[' + bl[1].trim() + ']';
      var lab = bareLabelLine(l); if (lab) return '[' + lab + ']';
      var ch = bareChordLine(l); return ch === null ? l : ch;
    }).join('\n');
  }

  // Возвращает { chords: [...], repeat: n, lyric: '...' } для строки исходного текста.
  // Тактовая запись: «||: [Eb] | [Ab] :|| (×2)», «| [Fm] | [Bb] |», «[C] % [G] %».
  // Если кроме тактовых черт и повтора в строке ничего нет — это строка аккордов.
  // Возвращает { repeat } или null. «||: … :||» без числа = ×2.
  function barLine(text) {
    var t = String(text || '').trim();
    if (!t) return { repeat: 1 };
    var hasRep = /\|\|?:|:\|\|?/.test(t);
    var rest = t.replace(/\|\|?:|:\|\|?|\|\||[|%\/\.\-–—]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!rest) return { repeat: hasRep ? 2 : 1 };
    var m = LINE_REPEAT_RE.exec(rest);
    if (m) return { repeat: parseInt(m[1] || m[2], 10) || 1 };
    return null;
  }
  // Повтор в конце строки со словами: «[C]Свят [G]Господь ×2», «… (2 раза)» — поётся и играется дважды
  var TAIL_REPEAT_RE = /\s+\(?\s*(?:[×xх*]\s*(\d{1,2})|(\d{1,2})\s*(?:раза?|[×xх]))\s*\)?\s*$/i;
  function parseLine(line) {
    var chords = [];
    String(line || '').replace(/\[([^\]]+)\]/g, function (_, inner) {
      var t = inner.trim();
      if (isChord(t)) chords.push(t);
      return '';
    });
    var lyric = String(line || '').replace(/\[[^\]]+\]/g, '').trim();
    var repeat = 1;
    var bars = chords.length ? barLine(lyric) : null;
    if (bars) { repeat = bars.repeat; lyric = ''; }
    else if (chords.length) { var tail = TAIL_REPEAT_RE.exec(lyric); if (tail) repeat = parseInt(tail[1] || tail[2], 10) || 1; }
    return { chords: chords, repeat: Math.max(1, Math.min(99, repeat)), lyric: lyric };
  }

  // Плоская последовательность аккордов блока + индексы начала строк.
  function blockSequence(lines) {
    var seq = [], bounds = [];
    (lines || []).forEach(function (l) {
      var p = parseLine(l);
      if (!p.chords.length) return;
      for (var r = 0; r < p.repeat; r++) { bounds.push(seq.length); seq.push.apply(seq, p.chords); }
    });
    return { seq: seq, bounds: bounds };
  }

  // ─────────────────────── COMPRESSION (DP) ───────────────────────
  // Оптимальная сегментация последовательности на литералы и повторы
  // (минимальная «длина описания»). Работает на ключах — годится и для
  // аккордов, и для целых строк.
  var MAX_PATTERN = 16;
  function compressKeys(keys, boundsArr, opts) {
    var unitPenalty = !(opts && opts.rows);
    var repCost = opts && opts.rows ? 0.5 : 1;
    var n = keys.length;
    var isB = {};
    (boundsArr || []).forEach(function (b) { isB[b] = true; });
    var hasBounds = !!(boundsArr && boundsArr.length);
    function aligned(i) { return !hasBounds || i === 0 || i === n || isB[i]; }
    function lineEdge(i) { return i === 0 || i === n || !!isB[i]; }
    function same(a, b, L) { for (var t = 0; t < L; t++) if (keys[a + t] !== keys[b + t]) return false; return true; }

    var cost = new Array(n + 1), choice = new Array(n + 1);
    cost[n] = 0;
    for (var i = n - 1; i >= 0; i--) {
      var best = 1 + cost[i + 1], ch = null;
      var maxL = Math.min(MAX_PATTERN, Math.floor((n - i) / 2));
      for (var L = 1; L <= maxL; L++) {
        var k = 1;
        while (k < 99 && i + (k + 1) * L <= n && same(i, i + k * L, L)) k++; // повтор хранится до ×99
        if (k < 2) continue;
        for (var kk = k; kk >= 2; kk--) {
          var end = i + kk * L;
          // «C C C G» — это строка из четырёх тактов, а не «C ×3» и отдельно «G»: один аккорд
          // сворачиваем, только если повтор занимает строки целиком (или звучит 4 раза и дольше)
          if (unitPenalty && L === 1 && kk < 4 && !(lineEdge(i) && lineEdge(end))) continue;
          var pen = 0.001 * L;
          // пару «F G» из конца одной строки и начала другой в «×2» не выдёргиваем
          var off = kk === 2 ? 0.6 : 0.35;
          if (!aligned(i)) pen += off;
          if (!aligned(end)) pen += off;
          if (unitPenalty && L === 1 && kk < 3) pen += 0.6;   // «G G» не схлопываем в «G ×2»
          var c = L + repCost + pen + cost[end];
          // При равной цене повтор, начинающийся раньше, лучше «хвоста» перед ним:
          // A D A D A → (A D)×2 A, а не A (D A)×2 — музыканты считают квадрат с начала
          if (c < best - 1e-9 || (ch === null && c <= best + 1e-6)) { best = c; ch = { L: L, k: kk }; }
        }
      }
      cost[i] = best; choice[i] = ch;
    }
    var pieces = [], pos = 0, litStart = -1;
    while (pos < n) {
      var c2 = choice[pos];
      if (!c2) { if (litStart < 0) litStart = pos; pos++; continue; }
      if (litStart >= 0) { pieces.push({ type: 'lit', start: litStart, len: pos - litStart }); litStart = -1; }
      pieces.push({ type: 'rep', start: pos, len: c2.L, k: c2.k });
      pos += c2.L * c2.k;
    }
    if (litStart >= 0) pieces.push({ type: 'lit', start: litStart, len: n - litStart });
    return pieces;
  }

  function chunk(arr, size) { var out = []; for (var i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size)); return out; }

  // Разбивка фразы на визуальные строки: по исходным переносам, но
  // «по аккорду на строку» склеиваем в строки по 4 (типичный квадрат).
  function splitRows(chords, relBounds) {
    if (!chords.length) return [];
    var cuts = (relBounds || []).filter(function (b) { return b > 0 && b < chords.length; }).sort(function (a, b) { return a - b; });
    var segs = [], prev = 0;
    cuts.forEach(function (c) { if (c > prev) { segs.push(chords.slice(prev, c)); prev = c; } });
    segs.push(chords.slice(prev));
    if (segs.length === 1) return chords.length > 8 ? chunk(chords, 4) : [chords];
    var allShort = segs.every(function (s) { return s.length <= 2; });
    if (allShort && chords.length >= 3) return chunk(chords, 4);
    var out = [];
    segs.forEach(function (s) { if (s.length > 8) out.push.apply(out, chunk(s, 4)); else out.push(s); });
    // трогаем только явный столбик: две и больше строк по одному аккорду
    return out.length >= 3 && out.filter(function (s) { return s.length === 1; }).length >= 2 ? joinShort(out) : out;
  }
  // Короткие строки песни («A», «A», «D E A») собираем в фразы около 4 аккордов: столбик из
  // одиночных аккордов читать на ходу нельзя. Строки не режем, длиннее 5 не собираем.
  function joinShort(segs) {
    var n = segs.length, best = new Array(n + 1), cut = new Array(n + 1);
    best[n] = 0;
    for (var i = n - 1; i >= 0; i--) {
      best[i] = Infinity;
      for (var j = i, len = 0; j < n; j++) {
        len += segs[j].length;
        if (j > i && len > 5) break;
        var c = (len >= 4 && j === i ? 0 : (len - 4) * (len - 4)) + best[j + 1]; // целую длинную строку не штрафуем
        if (c < best[i] || (c === best[i] && len <= 4)) { best[i] = c; cut[i] = j + 1; }
      }
    }
    var out = [];
    for (var p = 0; p < n; p = cut[p]) out.push([].concat.apply([], segs.slice(p, cut[p])));
    return out;
  }
  // Для показа: подряд идущие обрывки («A ×2», «D E A», «A ×3», «E») — один квадрат из фраз.
  // Звучание то же; сохранённая раскладка и редактор не меняются.
  function tidySquares(squares) {
    var out = [], run = [];
    function small(sq) { return sq.rows.length === 1 && sq.rows[0].repeat === 1 && sq.rows[0].chords.length <= 3 && sq.rows[0].chords.length * sq.repeat <= 4; }
    function flush() {
      var single = run.some(function (sq) { return sq.rows[0].chords.length === 1; });
      // пара «A D» и «E» — тоже одна фраза; но «A D ×2» и «A» остаются: там повтор важнее
      var pair = run.length === 2 && expandSquares(run).length <= 5 && run.every(function (sq) { return sq.repeat === 1 || sq.rows[0].chords.length === 1; });
      if (single && (run.length >= 3 || pair)) {
        out.push({ repeat: 1, rows: joinShort(run.map(function (sq) { return expandSquares([sq]); })).map(function (c) { return { chords: c, repeat: 1 }; }) });
      } else out.push.apply(out, run);
      run = [];
    }
    (squares || []).forEach(function (sq) { if (small(sq)) run.push(sq); else { flush(); out.push(sq); } });
    flush();
    // длинную строку делим пополам (8 → 4+4, 6 → 3+3): на телефоне она мельчала и переносилась где попало
    return out.map(function (sq) {
      var rows = [];
      sq.rows.forEach(function (r) {
        var n = r.chords.length;
        if (n <= 5 || r.repeat > 1) { rows.push(r); return; }
        var size = n > 8 ? 4 : Math.ceil(n / 2);
        chunk(r.chords, size).forEach(function (c) { rows.push({ chords: c, repeat: 1 }); });
      });
      // последний аккорд не оставляем на строке в одиночестве
      var last = rows[rows.length - 1], prev = rows[rows.length - 2];
      if (prev && last.chords.length === 1 && last.repeat === 1 && prev.repeat === 1 && prev.chords.length <= 4) {
        rows = rows.slice(0, -2).concat([{ chords: prev.chords.concat(last.chords), repeat: 1 }]);
      }
      return { repeat: sq.repeat, rows: rows };
    });
  }

  function relBounds(bounds, start, len) {
    return bounds.filter(function (b) { return b > start && b < start + len; }).map(function (b) { return b - start; });
  }

  // Главный анализатор блока: строки текста → квадраты.
  function analyzeBlock(lines) {
    var bs = blockSequence(lines);
    return analyzeSequence(bs.seq, bs.bounds);
  }

  function analyzeSequence(seq, bounds) {
    if (!seq.length) return [];
    var keys = seq.map(chordKey);
    var pieces = compressKeys(keys, bounds);
    var squares = [];
    pieces.forEach(function (p) {
      var part = seq.slice(p.start, p.start + p.len);
      var rb = relBounds(bounds, p.start, p.len);
      if (p.type === 'lit') {
        squares.push({ repeat: 1, rows: splitRows(part, rb).map(function (c) { return { chords: c, repeat: 1 }; }) });
        return;
      }
      // Переносы строк внутри повтора учитываем, только если они одинаковы во всех
      // повторениях; короткий повтор (до 4 аккордов) всегда одна строка: «A D ×2», а не «(A | D) ×2»
      var consistent = true;
      for (var r = 1; r < p.k; r++) {
        if (relBounds(bounds, p.start + r * p.len, p.len).join() !== rb.join()) consistent = false;
      }
      if (p.len <= 4) rb = [];
      else if (!consistent) { rb = []; for (var b4 = 4; b4 < p.len; b4 += 4) rb.push(b4); } // по 4 такта в строке
      // Повтор: внутри фразы ищем вложенные повторы (например (Am F)×2 C G)
      var inner = part.length >= 3 ? compressKeys(part.map(chordKey), rb) : [];
      var rows = [];
      if (inner.some(function (q) { return q.type === 'rep'; })) {
        inner.forEach(function (q) {
          var sub = part.slice(q.start, q.start + q.len);
          if (q.type === 'rep') rows.push({ chords: sub, repeat: q.k });
          else splitRows(sub, relBounds(rb, q.start, q.len)).forEach(function (c) { rows.push({ chords: c, repeat: 1 }); });
        });
      } else {
        rows = splitRows(part, rb).map(function (c) { return { chords: c, repeat: 1 }; });
      }
      squares.push({ repeat: p.k, rows: rows });
    });
    return normalizeSquares(squares);
  }

  // Строки (массивы аккордов) → квадраты; ищет повторы групп строк (A|B)×2.
  function squaresFromRows(rows) {
    rows = (rows || []).map(toChordArray).filter(function (r) { return r.length; });
    if (!rows.length) return [];
    var keys = rows.map(function (r) { return r.map(chordKey).join(' '); });
    var pieces = compressKeys(keys, null, { rows: true });
    var squares = [], litRows = [];
    function flushLit() { if (litRows.length) { squares.push({ repeat: 1, rows: litRows.map(function (r) { return { chords: r, repeat: 1 }; }) }); litRows = []; } }
    pieces.forEach(function (p) {
      var part = rows.slice(p.start, p.start + p.len);
      if (p.type === 'lit') { litRows.push.apply(litRows, part); return; }
      flushLit();
      var inner = part.length >= 2 ? compressKeys(part.map(function (r) { return r.map(chordKey).join(' '); }), null, { rows: true }) : [];
      var outRows = [];
      inner.forEach(function (q) {
        var sub = part.slice(q.start, q.start + q.len);
        if (q.type === 'rep' && q.len === 1) outRows.push({ chords: sub[0], repeat: q.k });
        else {
          // многострочный вложенный повтор — третий уровень не поддерживаем, разворачиваем
          var times = q.type === 'rep' ? q.k : 1;
          for (var t = 0; t < times; t++) sub.forEach(function (r) { outRows.push({ chords: r, repeat: 1 }); });
        }
      });
      if (!inner.length) outRows = part.map(function (r) { return { chords: r, repeat: 1 }; });
      squares.push({ repeat: p.k, rows: outRows });
    });
    flushLit();
    return normalizeSquares(squares);
  }

  // ─────────────────────── MODEL HELPERS ───────────────────────
  function toChordArray(r) {
    if (Array.isArray(r)) return r.map(function (c) { return String(c).trim(); }).filter(Boolean);
    if (r && Array.isArray(r.chords)) return toChordArray(r.chords);
    if (r && Array.isArray(r.__nestedArray)) return toChordArray(r.__nestedArray);
    if (typeof r === 'string') return r.trim().split(/\s+/).filter(Boolean);
    return [];
  }
  function clampRep(n) { n = parseInt(n, 10); return isFinite(n) && n >= 1 ? Math.min(99, n) : 1; }
  function clone(x) { return JSON.parse(JSON.stringify(x)); }

  // Чистит модель: пустые строки/квадраты убирает, повторы → целые 1..99,
  // квадрат из одной строки: repeat строки «поднимается» в repeat квадрата.
  function normalizeSquares(squares) {
    var out = [];
    (Array.isArray(squares) ? squares : []).forEach(function (sq) {
      if (!sq || !Array.isArray(sq.rows)) return; // повреждённые данные не должны ронять экран песни
      var rows = sq.rows.map(function (r) {
        return { chords: toChordArray(r), repeat: clampRep(r && r.repeat) };
      }).filter(function (r) { return r.chords.length; });
      if (!rows.length) return;
      var rep = clampRep(sq.repeat);
      if (rows.length === 1 && rows[0].repeat > 1) { rep = Math.min(99, rep * rows[0].repeat); rows[0].repeat = 1; }
      out.push({ repeat: rep, rows: rows });
    });
    return out;
  }

  function expandSquares(squares) {
    var flat = [];
    (squares || []).forEach(function (sq) {
      for (var a = 0; a < clampRep(sq.repeat); a++) {
        sq.rows.forEach(function (r) { for (var b = 0; b < clampRep(r.repeat); b++) flat.push.apply(flat, r.chords); });
      }
    });
    return flat;
  }

  // Приводит любую сохранённую запись (v1 {rows,mult}, AI {rows}, v2) к v2.
  function normalizeEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    var squares;
    if (Array.isArray(entry.squares)) squares = normalizeSquares(entry.squares);
    else if (Array.isArray(entry.rows)) {
      var mult = Array.isArray(entry.mult) ? entry.mult : [];
      squares = normalizeSquares(entry.rows.map(function (r, i) {
        return { repeat: clampRep(mult[i]), rows: [{ chords: toChordArray(r), repeat: 1 }] };
      }));
    } else return null;
    return {
      v: 2,
      squares: squares,
      key: typeof entry.key === 'string' ? entry.key : null,
      baseTranspose: entry.baseTranspose | 0,
      baseNotation: entry.baseNotation === 'flat' || entry.baseNotation === 'sharp' ? entry.baseNotation : null
    };
  }

  function makeEntry(squares, key, baseTranspose, baseNotation) {
    return { v: 2, squares: normalizeSquares(squares), key: key || null, baseTranspose: baseTranspose | 0, baseNotation: baseNotation || null };
  }

  function transposeSquares(squares, semis, notation) {
    return (squares || []).map(function (sq) {
      return { repeat: sq.repeat, rows: sq.rows.map(function (r) {
        return { chords: r.chords.map(function (c) { return transposeChord(c, semis, notation); }), repeat: r.repeat };
      }) };
    });
  }

  // Квадраты записи в текущей транспозиции песни (относительно baseTranspose).
  function entrySquaresAt(entry, transpose, notation) {
    var e = normalizeEntry(entry);
    if (!e) return [];
    var delta = (transpose | 0) - e.baseTranspose;
    if (!delta && !notation) return e.squares;
    return transposeSquares(e.squares, delta, notation);
  }

  // ─────────────────────── BLOCK KEYS / LAYOUT ───────────────────────
  function baseLabel(label) { return String(label || '').trim().toLowerCase().replace(/\s+/g, ' '); }
  function genericLabel(label) {
    return baseLabel(label).replace(/\b(i{1,3}|iv|vi{0,3}|ix|\d+)\b/g, '').replace(/[\s\-_.:]+/g, ' ').trim();
  }
  function blockKeys(blocks) {
    var counts = {};
    return (blocks || []).map(function (b) {
      var base = baseLabel(b && b.label);
      counts[base] = (counts[base] || 0) + 1;
      return 'k2:' + base + '#' + counts[base];
    });
  }
  function isV2Key(k) { return typeof k === 'string' && k.indexOf('k2:') === 0; }

  // { [bi]: entry } → { [bi]: normalizedEntry } для текущих блоков:
  // сначала по стабильному ключу, легаси-записи без ключа — по индексу.
  function resolveLayout(layout, blocks) {
    var res = {};
    if (!layout || typeof layout !== 'object') return res;
    var keys = blockKeys(blocks);
    var used = {};
    Object.keys(layout).forEach(function (k) {
      var e = normalizeEntry(layout[k]);
      if (!e || !isV2Key(e.key)) return;
      var bi = keys.indexOf(e.key);
      if (bi >= 0 && !used[bi]) { res[bi] = e; used[bi] = true; }
    });
    Object.keys(layout).forEach(function (k) {
      var e = normalizeEntry(layout[k]);
      if (!e || isV2Key(e.key)) return;
      var bi = parseInt(k, 10);
      if (isFinite(bi) && bi >= 0 && bi < keys.length && !used[bi]) { e.key = keys[bi]; res[bi] = e; used[bi] = true; }
    });
    return res;
  }

  // Перенос раскладки после правки текста песни (блоки могли добавиться/удалиться/переставиться).
  function remapLayout(layout, oldBlocks, newBlocks) {
    var resolvedOld = resolveLayout(layout, oldBlocks);
    var newKeys = blockKeys(newBlocks);
    var out = {};
    Object.keys(resolvedOld).forEach(function (bi) {
      var e = resolvedOld[bi];
      var ni = newKeys.indexOf(e.key);
      if (ni >= 0 && !out[ni]) out[ni] = e;
    });
    return out;
  }

  // Убирает из раскладки пустые записи; возвращает null если пусто (не хранить пустой объект).
  function compactLayout(layout) {
    var out = {}, any = false;
    Object.keys(layout || {}).forEach(function (k) {
      var e = normalizeEntry(layout[k]);
      if (e && e.squares.length) { out[k] = e; any = true; }
    });
    return any ? out : null;
  }

  // ─────────────────────── TEXT FORMAT ───────────────────────
  // Блок:  [Припев]
  //        Am F C G ×4                — квадрат из одной строки, 4 раза
  //        (Am F ×2 | C G) ×2         — квадрат из двух строк, 2 раза; первая строка ×2 внутри
  //        (                           — многострочная запись группы
  //        Em C
  //        G D
  //        ) ×2
  var REP_TAIL_RE = /(?:^|\s)(?:[×xXхХ*]\s*(\d{1,2})|(\d{1,2})\s*[×xXхХ])\s*$/;
  var REP_GLUED_RE = /([A-H][^\s]*?)[×*](\d{1,2})$/;

  function parseRowText(s, invalid) {
    s = String(s || '').replace(/\|/g, ' ').trim();
    var rep = 1;
    var m = REP_TAIL_RE.exec(s);
    if (m) { rep = clampRep(m[1] || m[2]); s = s.slice(0, m.index).trim(); }
    else {
      var g = REP_GLUED_RE.exec(s);
      if (g) { rep = clampRep(g[2]); s = s.slice(0, g.index) + g[1]; }
    }
    var chords = [];
    s.split(/\s+/).filter(Boolean).forEach(function (t) {
      t = t.replace(/^[\[(]+|[\])]+$/g, '').replace(/,$/, '');
      if (!t || t === '-' || t === '–') return;
      if (t === '%') { if (chords.length) chords.push(chords[chords.length - 1]); return; }
      if (isChord(t)) chords.push(t); else if (invalid) invalid.push(t);
    });
    return { chords: chords, repeat: rep };
  }

  function parseSquaresText(text, invalid) {
    var lines = String(text || '').split('\n');
    var squares = [];
    var group = null;
    lines.forEach(function (raw) {
      var line = raw.trim();
      if (!line) return;
      if (group) {
        var close = /^(.*)\)\s*(?:[×xXхХ*]\s*(\d{1,2}))?\s*$/.exec(line);
        if (close) {
          if (close[1].trim()) close[1].split('|').forEach(function (p) { if (p.trim()) group.rows.push(parseRowText(p, invalid)); });
          group.repeat = clampRep(close[2]);
          squares.push(group); group = null;
        } else line.split('|').forEach(function (p) { if (p.trim()) group.rows.push(parseRowText(p, invalid)); });
        return;
      }
      var inline = /^\((.*)\)\s*(?:[×xXхХ*]\s*(\d{1,2}))?\s*$/.exec(line);
      if (inline) {
        squares.push({ repeat: clampRep(inline[2]), rows: inline[1].split('|').filter(function (p) { return p.trim(); }).map(function (p) { return parseRowText(p, invalid); }) });
        return;
      }
      if (line[0] === '(') {
        group = { repeat: 1, rows: [] };
        var rest = line.slice(1).trim();
        if (rest) rest.split('|').forEach(function (p) { if (p.trim()) group.rows.push(parseRowText(p, invalid)); });
        return;
      }
      var row = parseRowText(line, invalid);
      squares.push({ repeat: row.repeat, rows: [{ chords: row.chords, repeat: 1 }] });
    });
    if (group) squares.push(group); // незакрытая скобка — прощаем
    return normalizeSquares(squares);
  }

  function rowToText(r) { return r.chords.join(' ') + (r.repeat > 1 ? ' ×' + r.repeat : ''); }
  // exact — в поле правки: квадрат из нескольких строк остаётся одним квадратом, «(C G | D A)»
  function squaresToText(squares, exact) {
    return normalizeSquares(squares).map(function (sq) {
      if (sq.rows.length === 1) return rowToText(sq.rows[0]) + (sq.repeat > 1 ? ' ×' + sq.repeat : '');
      // Не повторяющийся квадрат без вложенных повторов — просто строки (читабельнее)
      if (sq.repeat === 1 && !exact) return sq.rows.map(rowToText).join('\n');
      return '(' + sq.rows.map(rowToText).join(' | ') + ')' + (sq.repeat > 1 ? ' ×' + sq.repeat : '');
    }).join('\n');
  }

  // Полный текст «только аккорды» → [{label, squares}]
  function parseChordsOnlyText(text) {
    var out = [], cur = null, buf = [], invalid = [];
    function flush() { if (cur) { cur.squares = parseSquaresText(buf.join('\n'), invalid); out.push(cur); } buf = []; }
    String(text || '').replace(/\r/g, '').split('\n').forEach(function (line) {
      var m = /^\s*\[([^\]]+)\]\s*$/.exec(line);
      if (m && !isChord(m[1].trim())) { flush(); cur = { label: m[1].trim() }; return; }
      if (!cur) { if (!line.trim()) return; cur = { label: '' }; }
      buf.push(line);
    });
    flush();
    out.invalid = invalid;
    return out;
  }

  // Сопоставление по метке и порядку появления метки: 2-й [Припев] → 2-й [Припев].
  function buildLayoutFromText(parsed, blocks, baseTranspose, baseNotation) {
    var keys = blockKeys(blocks);
    var layout = {}, unmatched = [], seen = {};
    (parsed || []).forEach(function (pb) {
      var base = baseLabel(pb.label);
      seen[base] = (seen[base] || 0) + 1;
      var key = 'k2:' + base + '#' + seen[base];
      var bi = keys.indexOf(key);
      if (bi < 0 && !base) {
        bi = (blocks || []).findIndex(function (b) { return !baseLabel(b.label); });
      }
      if (bi < 0) { unmatched.push(pb.label || '(без метки)'); return; }
      if (!pb.squares.length) return;
      layout[bi] = makeEntry(pb.squares, keys[bi], baseTranspose, baseNotation);
    });
    return { layout: layout, unmatched: unmatched, invalid: parsed && parsed.invalid ? parsed.invalid : [] };
  }

  // Раскладка → текст (в оригинальной тональности: transpose 0).
  function layoutToText(layout, blocks) {
    var res = resolveLayout(layout, blocks);
    return Object.keys(res).map(Number).sort(function (a, b) { return a - b; }).map(function (bi) {
      var sq = entrySquaresAt(res[bi], 0, res[bi].baseNotation);
      var label = blocks[bi] && blocks[bi].label ? '[' + blocks[bi].label + ']\n' : '';
      return label + squaresToText(sq, true);
    }).join('\n\n');
  }

  // ─────────────────────── SONG ANALYSIS ───────────────────────
  // blocks: [{label, lines}] (как из parseSong). layout — song.chordsOnlyLayout.
  // Результат на каждый блок: { bi, label, squares, manual, repeatOf, sig }
  function analyzeSong(blocks, layout, transpose, notation) {
    var resolved = resolveLayout(layout, blocks);
    var out = [];
    (blocks || []).forEach(function (b, bi) {
      var manual = !!resolved[bi];
      var squares = manual ? reskinSquares(entrySquaresAt(resolved[bi], transpose, notation), blockSequence(b.lines).seq) : analyzeBlock(b.lines);
      // ручная раскладка, совпавшая с автоматической, — не «свои квадраты»
      if (manual && JSON.stringify(squares) === JSON.stringify(analyzeBlock(b.lines))) manual = false;
      var sig = expandSquares(squares).map(chordKey).join(' ');
      var repeatOf = null;
      if (sig) {
        for (var j = out.length - 1; j >= 0; j--) {
          if (out[j].sig === sig && genericLabel(out[j].label) === genericLabel(b.label)) { repeatOf = out[j].repeatOf != null ? out[j].repeatOf : out[j].bi; break; }
        }
      }
      var item = { bi: bi, label: b.label || '', squares: squares, manual: manual, repeatOf: repeatOf, sig: sig };
      // Блок без аккордов, но с меткой («[Припев]» без текста или куплет только со словами):
      // в структуре он есть. Если такая часть уже звучала с аккордами — играем те же аккорды.
      if (!sig && item.label) {
        var g = genericLabel(item.label), src = null;
        for (var k = out.length - 1; k >= 0; k--) {
          if (out[k].sig && !out[k].inherited && genericLabel(out[k].label) === g) { src = out[k]; break; }
        }
        if (src) {
          item.squares = clone(src.squares); item.sig = src.sig; item.inherited = true;
          item.repeatOf = src.repeatOf != null ? src.repeatOf : src.bi;
        } else item.empty = true;
      }
      out.push(item);
    });
    return out;
  }

  // Форма песни: [{label, count, bi}] — подряд идущие одинаковые блоки склеены (×N).
  function songForm(analysis) {
    var form = [];
    (analysis || []).forEach(function (a) {
      if (!a.label && !a.sig) return;
      var last = form[form.length - 1];
      if (last && last.sig === a.sig && genericLabel(last.label) === genericLabel(a.label) && a.sig) { last.count++; return; }
      form.push({ label: a.label || '—', count: 1, bi: a.bi, sig: a.sig });
    });
    return form;
  }


  // ─────────────────────── ARRANGEMENT (порядок песни) ───────────────────────
  // song.arrangement = [{ ref: 'k2:припев#1', repeat: 2 }, ...]
  // ref — ключ «оригинального» блока (повторный припев с теми же аккордами
  // ссылается на первый). null/пусто = порядок как в тексте.
  function normalizeArrangement(arr) {
    var out = [];
    (Array.isArray(arr) ? arr : []).forEach(function (it) {
      if (!it || typeof it.ref !== 'string' || !it.ref) return;
      var rep = clampRep(it.repeat);
      var last = out[out.length - 1];
      if (last && last.ref === it.ref) last.repeat = Math.min(99, last.repeat + rep);
      else out.push({ ref: it.ref, repeat: rep });
    });
    return out;
  }
  function defaultArrangement(blocks, analysis) {
    var keys = blockKeys(blocks), out = [];
    var lastA = null;
    (analysis || []).forEach(function (a) {
      if (!a.sig && !a.label) return; // безымянный блок только со словами в режиме «Аккорды» не играется
      var rp = Math.max(1, (blocks[a.bi] && blocks[a.bi].repeat) || 1); // «#repeat:2» у блока
      if (lastA && lastA.sig === a.sig && genericLabel(lastA.label) === genericLabel(a.label)) { out[out.length - 1].repeat += rp; return; }
      out.push({ ref: keys[a.bi], repeat: rp });
      lastA = a;
    });
    return out;
  }
  // → [{ bi, ref, repeat }] только существующие части; пусто → порядок по тексту
  // Порядок «по тексту» из прежних версий (там части без аккордов не попадали в порядок)
  function legacyDefaultArrangement(blocks, analysis) {
    return defaultArrangement(blocks, (analysis || []).filter(function (a) { return a.sig && !a.inherited; }));
  }
  function isLegacyDefault(src, blocks, analysis) {
    return src.length > 0 && JSON.stringify(src) === JSON.stringify(legacyDefaultArrangement(blocks, analysis));
  }
  function resolveArrangement(arr, blocks, analysis) {
    var keys = blockKeys(blocks);
    var src = normalizeArrangement(arr);
    if (isLegacyDefault(src, blocks, analysis)) src = [];
    var res = [];
    src.forEach(function (it) { var bi = keys.indexOf(it.ref); if (bi >= 0) res.push({ bi: bi, ref: it.ref, repeat: it.repeat }); });
    if (!res.length) {
      return defaultArrangement(blocks, analysis).map(function (it) { return { bi: keys.indexOf(it.ref), ref: it.ref, repeat: it.repeat }; });
    }
    return res;
  }
  function isDefaultArrangement(arr, blocks, analysis) {
    var src = normalizeArrangement(arr);
    return JSON.stringify(src) === JSON.stringify(defaultArrangement(blocks, analysis)) || isLegacyDefault(src, blocks, analysis);
  }
  // Части, из которых можно собирать порядок (без дублей-повторов)
  function uniqueParts(blocks, analysis) {
    var keys = blockKeys(blocks);
    var seenEmpty = {};
    return (analysis || []).filter(function (a) {
      if (a.empty) { var g = genericLabel(a.label); if (seenEmpty[g]) return false; seenEmpty[g] = 1; return true; }
      return a.sig && a.repeatOf == null;
    })
      .map(function (a) { return { bi: a.bi, ref: keys[a.bi], label: a.label || 'Без метки' }; });
  }
  // После правки текста: ссылки на исчезнувшие блоки отбрасываются;
  // mapping (необязательно) — явное переименование { oldKey: newKey }.
  function remapArrangement(arr, newBlocks, mapping) {
    if (!Array.isArray(arr) || !arr.length) return null;
    var keys = blockKeys(newBlocks);
    var out = normalizeArrangement(arr.map(function (it) {
      var ref = mapping && Object.prototype.hasOwnProperty.call(mapping, it.ref) ? mapping[it.ref] : it.ref;
      return { ref: ref, repeat: it.repeat };
    }).filter(function (it) { return it.ref && keys.indexOf(it.ref) >= 0; }));
    return out.length ? out : null;
  }
  var arrOps = {
    move: function (arr, from, to) {
      var a = clone(arr); if (from < 0 || from >= a.length) return normalizeArrangement(a);
      to = Math.max(0, Math.min(a.length - 1, to));
      var it = a.splice(from, 1)[0]; a.splice(to, 0, it);
      return a; // без склейки: пользователь видит ровно то, что двигал
    },
    setRepeat: function (arr, i, n) { var a = clone(arr); if (a[i]) a[i].repeat = clampRep(n); return a; },
    remove: function (arr, i) { var a = clone(arr); a.splice(i, 1); return a; },
    insert: function (arr, at, ref) {
      var a = clone(arr); var i = at == null ? a.length : Math.max(0, Math.min(at, a.length));
      a.splice(i, 0, { ref: ref, repeat: 1 }); return a;
    },
    duplicate: function (arr, i) { var a = clone(arr); if (a[i]) a.splice(i + 1, 0, clone(a[i])); return a; }
  };

  // ─────────────────────── SONG CHART (краткий вид) ───────────────────────
  // Разные квадраты песни получают буквы A, B, C… (по первому появлению),
  // каждая часть — последовательность букв с повторами: «Куплет 1: A ×2 B».
  function squareSig(sq) {
    // по звучанию: «Am F | C G» в две строки и «Am F C G» в одну — один и тот же квадрат
    return expandSquares([{ repeat: 1, rows: sq.rows }]).map(chordKey).join(' ');
  }
  // Номер квадрата римскими цифрами: 0 → I, 1 → II, 3 → IV, 8 → IX …
  function romanName(i) {
    var n = i + 1, out = '';
    [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']]
      .forEach(function (p) { while (n >= p[0]) { out += p[1]; n -= p[0]; } });
    return out;
  }
  function songChart(analysis, items) {
    var bySig = {}, colorBySig = {}, patterns = [];
    function letterOf(sq) {
      var k = squareSig(sq);
      if (!bySig[k]) {
        var idx = patterns.length;
        bySig[k] = romanName(idx); colorBySig[k] = idx % 8;
        patterns.push({ letter: bySig[k], color: idx % 8, sig: k, square: { repeat: 1, rows: clone(sq.rows) }, uses: 0 });
      }
      return bySig[k];
    }
    var sections = [];
    (items || []).forEach(function (it, i) {
      var a = analysis[it.bi]; if (!a) return;
      if (!a.squares.length) {
        if (a.label) sections.push({ item: i, bi: it.bi, label: a.label, repeat: it.repeat || 1, seq: [], empty: true });
        return;
      }
      var seq = [];
      a.squares.forEach(function (sq) {
        var L = letterOf(sq), last = seq[seq.length - 1];
        patterns.forEach(function (p) { if (p.letter === L) p.uses += sq.repeat * (it.repeat || 1); });
        if (last && last.letter === L) last.repeat += sq.repeat; else seq.push({ letter: L, repeat: sq.repeat });
      });
      seq.forEach(function (x) { x.color = patterns.filter(function (p) { return p.letter === x.letter; })[0].color; });
      sections.push({ item: i, bi: it.bi, label: a.label || '', repeat: it.repeat || 1, seq: seq });
    });
    return { patterns: patterns, sections: sections, letters: bySig, colors: colorBySig };
  }

  // ─────────────────────── SYNC: правки аккордов между текстом и квадратами ───────────────────────
  // Выравнивание двух последовательностей ключей (Левенштейн). subCost=2 — только совпадения (LCS).
  // Правки (ins/del) при равной цене относятся к концу — так «добавил аккорд в конец» не уезжает в начало.
  function alignOps(a, b, subCost) {
    subCost = subCost == null ? 1 : subCost;
    var n = a.length, m = b.length;
    if ((n + 1) * (m + 1) > 4000000) return null;
    var W = m + 1, D = new Int32Array((n + 1) * W), i, j;
    for (i = 0; i <= n; i++) D[i * W] = i;
    for (j = 0; j <= m; j++) D[j] = j;
    for (i = 1; i <= n; i++) for (j = 1; j <= m; j++) {
      var d = D[(i - 1) * W + j - 1] + (a[i - 1] === b[j - 1] ? 0 : subCost);
      var u = D[(i - 1) * W + j] + 1, l = D[i * W + j - 1] + 1;
      D[i * W + j] = d < u ? (d < l ? d : l) : (u < l ? u : l);
    }
    var ops = []; i = n; j = m;
    while (i > 0 || j > 0) {
      var cur = D[i * W + j];
      if (j > 0 && cur === D[i * W + j - 1] + 1) { ops.push({ t: 'ins', i: i, j: j - 1 }); j--; }
      else if (i > 0 && cur === D[(i - 1) * W + j] + 1) { ops.push({ t: 'del', i: i - 1 }); i--; }
      else { ops.push({ t: a[i - 1] === b[j - 1] ? 'eq' : 'sub', i: i - 1, j: j - 1 }); i--; j--; }
    }
    return ops.reverse();
  }
  function seqKeys(arr) { return (arr || []).map(chordKey); }
  // Развёртка квадратов с привязкой каждой позиции к ячейке (квадрат, строка, аккорд)
  function expandSlots(squares) {
    var out = [];
    squares.forEach(function (sq, si) {
      for (var a = 0; a < clampRep(sq.repeat); a++) sq.rows.forEach(function (r, ri) {
        for (var b = 0; b < clampRep(r.repeat); b++) r.chords.forEach(function (c, ci) { out.push({ si: si, ri: ri, ci: ci, chord: c }); });
      });
    });
    return out;
  }
  function unrollSquare(sq) {
    var rows = [];
    for (var a = 0; a < clampRep(sq.repeat); a++) sq.rows.forEach(function (r) {
      for (var b = 0; b < clampRep(r.repeat); b++) rows.push({ chords: r.chords.slice(), repeat: 1, ref: r.ref });
    });
    return { repeat: 1, rows: rows };
  }
  // Переносит правки (oldSeq → newSeq) на другую структуру квадратов target.
  // Позиции target сопоставляются со старой последовательностью; замены, удаления и вставки
  // применяются к ячейкам. Если ячейка повторяется (×2), а правка затронула не все повторы —
  // такой квадрат разворачивается, чтобы звучание совпало. Поле ref у строк сохраняется.
  function projectEdits(oldSeq, newSeq, target) {
    var sq = clone(target || []);
    var tExp = expandSlots(sq);
    var oldK = seqKeys(oldSeq), newK = seqKeys(newSeq), tK = tExp.map(function (x) { return chordKey(x.chord); });
    var map = [], i;
    for (i = 0; i < oldK.length; i++) map.push(-1);
    if (oldK.join('\u0001') === tK.join('\u0001')) { for (i = 0; i < map.length; i++) map[i] = i; }
    else {
      var al = alignOps(oldK, tK, 2);
      if (!al) return { squares: sq, applied: 0, unmapped: oldK.length };
      al.forEach(function (o) { if (o.t === 'eq') map[o.i] = o.j; });
    }
    var edits = alignOps(oldK, newK, 1);
    if (!edits) return { squares: sq, applied: 0, unmapped: 0 };
    var posEdit = {}, insAfter = {}, insBefore = {}, insEmpty = [], applied = 0, unmapped = 0;
    edits.forEach(function (o) {
      if (o.t === 'eq') {
        // та же нота другим написанием (A# → Bb) — берём новое написание
        if (map[o.i] >= 0 && oldSeq[o.i] !== newSeq[o.j] && tExp[map[o.i]].chord !== newSeq[o.j]) { posEdit[map[o.i]] = { sub: newSeq[o.j] }; applied++; }
        return;
      }
      if (o.t === 'sub' || o.t === 'del') {
        var p = map[o.i];
        if (p < 0) { unmapped++; return; }
        posEdit[p] = o.t === 'sub' ? { sub: newSeq[o.j] } : { del: true };
        applied++;
        return;
      }
      var k, done = false;
      for (k = o.i - 1; k >= 0 && !done; k--) if (map[k] >= 0) { (insAfter[map[k]] = insAfter[map[k]] || []).push(newSeq[o.j]); done = true; }
      for (k = o.i; k < map.length && !done; k++) if (map[k] >= 0) { (insBefore[map[k]] = insBefore[map[k]] || []).push(newSeq[o.j]); done = true; }
      if (!done) { if (tExp.length) { unmapped++; return; } insEmpty.push(newSeq[o.j]); }
      applied++;
    });
    if (!applied) return { squares: sq, applied: 0, unmapped: unmapped };
    function sig(p) {
      var e = posEdit[p];
      return (e ? (e.del ? 'D' : 'S' + e.sub) : 'K') + '|' + (insAfter[p] || []).join(',') + '|' + (insBefore[p] || []).join(',');
    }
    // конфликт: одна и та же ячейка (из-за повтора) должна измениться по-разному → разворачиваем квадрат.
    // Учитываем только позиции, сопоставленные с исходником: остальные (лишние повторы) нейтральны.
    var mapped = {};
    map.forEach(function (p) { if (p >= 0) mapped[p] = true; });
    var bySlot = {}, bad = {};
    tExp.forEach(function (x, p) { if (!mapped[p]) return; var key = x.si + ':' + x.ri + ':' + x.ci; (bySlot[key] = bySlot[key] || []).push(p); });
    Object.keys(bySlot).forEach(function (key) {
      var ps = bySlot[key], s0 = sig(ps[0]);
      for (var t = 1; t < ps.length; t++) if (sig(ps[t]) !== s0) { bad[tExp[ps[0]].si] = true; break; }
    });
    sq = sq.map(function (q, si) { return bad[si] ? unrollSquare(q) : q; });
    tExp = expandSlots(sq);
    var first = {};
    tExp.forEach(function (x, p) { var key = x.si + ':' + x.ri + ':' + x.ci; if (!(key in first) || (mapped[p] && !mapped[first[key]])) first[key] = p; });
    var out = sq.map(function (q, si) {
      return { repeat: q.repeat, rows: q.rows.map(function (r, ri) {
        var chords = [];
        r.chords.forEach(function (c, ci) {
          var p = first[si + ':' + ri + ':' + ci], e = posEdit[p];
          (insBefore[p] || []).forEach(function (v) { chords.push(v); });
          if (!e) chords.push(c); else if (!e.del) chords.push(e.sub);
          (insAfter[p] || []).forEach(function (v) { chords.push(v); });
        });
        return { chords: chords, repeat: r.repeat, ref: r.ref };
      }).filter(function (r) { return r.chords.length; }) };
    }).filter(function (q) { return q.rows.length; });
    if (insEmpty.length) out.push({ repeat: 1, rows: [{ chords: insEmpty, repeat: 1 }] });
    return { squares: out, applied: applied, unmapped: unmapped };
  }

  // Правка квадратов в режиме «Аккорды» → аккорды в тексте.
  // Сравниваются ЯЧЕЙКИ раскладки (без развёртки повторов), поэтому смена ×N, деление и склейка строк
  // текст не трогают. Правка ячейки применяется ко всем местам текста, где эта ячейка звучит.
  // Если раскладка до правки не совпадает с текстом (точно или циклически) — текст не меняем:
  // неизвестно, какие аккорды в словах соответствуют ячейкам (так раньше появлялись лишние аккорды).
  function flatSlots(squares) {
    var out = [];
    (squares || []).forEach(function (sq, si) { sq.rows.forEach(function (r, ri) { r.chords.forEach(function (c, ci) { out.push({ si: si, ri: ri, ci: ci, chord: c }); }); }); });
    return out;
  }
  function projectSlotEdits(oldSq, newSq, target) {
    var tgt = clone(target || []);
    var of = flatSlots(oldSq), nf = flatSlots(newSq);
    var ofK = of.map(function (x) { return chordKey(x.chord); }), nfK = nf.map(function (x) { return chordKey(x.chord); });
    var same = of.length === nf.length && of.every(function (x, i) { return x.chord === nf[i].chord; });
    if (same) return { squares: tgt, applied: 0, mismatch: false };
    // играется то же самое (развернули/свернули повтор, перестроили строки) или уже как в тексте — слова не трогаем
    var neK = expandSquares(newSq || []).map(chordKey).join('\u0001');
    if (neK === expandSquares(oldSq || []).map(chordKey).join('\u0001') ||
        neK === expandSlots(tgt).map(function (x) { return chordKey(x.chord); }).join('\u0001')) return { squares: tgt, applied: 0, mismatch: false };
    var slotIdx = {};
    of.forEach(function (x, i) { slotIdx[x.si + ':' + x.ri + ':' + x.ci] = i; });
    var oExp = expandSlots(oldSq || []).map(function (x) { return slotIdx[x.si + ':' + x.ri + ':' + x.ci]; });
    var oK = oExp.map(function (i) { return ofK[i]; });
    var tExp = expandSlots(tgt), tK = tExp.map(function (x) { return chordKey(x.chord); });
    var textSlot = [];
    if (oK.length && tK.length && tK.length % oK.length === 0 && tK.every(function (k, p) { return k === oK[p % oK.length]; })) {
      textSlot = tK.map(function (k, p) { return oExp[p % oExp.length]; });
    } else if (oK.length || tK.length) {
      return { squares: tgt, applied: 0, mismatch: true };
    }
    var edits = alignOps(ofK, nfK, 1);
    if (!edits) return { squares: tgt, applied: 0, mismatch: true };
    var posEdit = {}, insAfter = {}, insBefore = {}, insEmpty = [], applied = 0;
    edits.forEach(function (o) {
      if (o.t === 'eq') { if (of[o.i].chord !== nf[o.j].chord) { posEdit[o.i] = { sub: nf[o.j].chord }; applied++; } return; }
      if (o.t === 'sub') { posEdit[o.i] = { sub: nf[o.j].chord }; applied++; return; }
      if (o.t === 'del') { posEdit[o.i] = { del: true }; applied++; return; }
      var v = nf[o.j].chord;
      if (!of.length) insEmpty.push(v);
      else if (o.i < of.length && (nf[o.j].ci === 0 || o.i === 0)) (insBefore[o.i] = insBefore[o.i] || []).push(v);
      else (insAfter[o.i - 1] = insAfter[o.i - 1] || []).push(v);
      applied++;
    });
    if (!applied) return { squares: tgt, applied: 0, mismatch: false };
    var firstPos = {};
    tExp.forEach(function (x, p) { var key = x.si + ':' + x.ri + ':' + x.ci; if (!(key in firstPos)) firstPos[key] = p; });
    var out = tgt.map(function (q, si) {
      return { repeat: q.repeat, rows: q.rows.map(function (r, ri) {
        var chords = [];
        r.chords.forEach(function (c, ci) {
          var s = textSlot[firstPos[si + ':' + ri + ':' + ci]], e = posEdit[s];
          (insBefore[s] || []).forEach(function (v) { chords.push(v); });
          if (!e) chords.push(c); else if (!e.del) chords.push(e.sub);
          (insAfter[s] || []).forEach(function (v) { chords.push(v); });
        });
        return { chords: chords, repeat: r.repeat, ref: r.ref };
      }).filter(function (r) { return r.chords.length; }) };
    }).filter(function (q) { return q.rows.length; });
    if (insEmpty.length) out.push({ repeat: 1, rows: [{ chords: insEmpty, repeat: 1 }] });
    return { squares: out, applied: applied, mismatch: false };
  }

  // Аккорды всегда из текста песни: ручные квадраты задают только раскладку (повторы, строки).
  // Старая раскладка, расходящаяся с текстом (правки до синхронизации, ошибка AI), получает
  // аккорды из текста; ячейка меняется, только если все её повторы указывают на одно и то же.
  function reskinSquares(squares, textSeq) {
    var exp = expandSlots(squares || []);
    if (!exp.length || !textSeq || !textSeq.length) return squares;
    var ek = exp.map(function (x) { return chordKey(x.chord); }), tk = seqKeys(textSeq);
    if (ek.join('\u0001') === tk.join('\u0001')) return squares;
    // Сопоставляем позиция в позицию: число аккордов совпадает, или текст записан
    // один раз, а раскладка играет его ×N. Иначе раскладка устроена по-другому — не трогаем.
    if (exp.length % tk.length !== 0) return squares;
    var vals = {};
    exp.forEach(function (x, p) {
      var key = x.si + ':' + x.ri + ':' + x.ci;
      (vals[key] = vals[key] || []).push(textSeq[p % textSeq.length]);
    });
    var changed = false;
    var out = squares.map(function (sq, si) {
      return { repeat: sq.repeat, rows: sq.rows.map(function (r, ri) {
        return { chords: r.chords.map(function (c, ci) {
          var v = vals[si + ':' + ri + ':' + ci];
          // все повторы ячейки должны указывать на один аккорд, иначе ячейку не трогаем
          if (!v || !v.every(function (y) { return chordKey(y) === chordKey(v[0]); })) return c;
          if (chordKey(v[0]) !== chordKey(c)) { changed = true; return v[0]; }
          return c;
        }), repeat: r.repeat };
      }) };
    });
    return changed ? out : squares;
  }

  // Аккорды строки текста с их местом: off — позиция в тексте без аккордов, col — колонка в строке
  function chordTokens(raw) {
    var out = [], text = '', last = 0, re = /\[([^\]]+)\]/g, m;
    raw = String(raw || '');
    while ((m = re.exec(raw))) {
      var inner = m[1].trim();
      if (!isChord(inner)) continue;
      text += raw.slice(last, m.index);
      out.push({ chord: inner, off: text.length, col: m.index, end: m.index + m[0].length });
      last = m.index + m[0].length;
    }
    text += raw.slice(last);
    return { tokens: out, text: text };
  }
  function isChordOnlyText(text) { return !!barLine(text); }
  function nextWordStart(text, off) {
    var i = off;
    while (i < text.length && !/\s/.test(text[i])) i++;
    while (i < text.length && /\s/.test(text[i])) i++;
    return i;
  }
  // Новые аккорды в строке с сохранением мест: заменённый аккорд остаётся над тем же словом,
  // добавленный встаёт за предыдущим, удалённый просто исчезает. Строка аккордов над текстом
  // сохраняет колонки, чтобы аккорды не съезжали относительно слов ниже.
  function applyChordsToRaw(raw, newChords) {
    raw = String(raw || '');
    var parsed = chordTokens(raw), toks = parsed.tokens, text = parsed.text;
    newChords = (newChords || []).slice();
    if (toks.map(function (t) { return t.chord; }).join('\u0001') === newChords.join('\u0001')) return raw;
    var ops = alignOps(seqKeys(toks.map(function (t) { return t.chord; })), seqKeys(newChords), 1) || [];
    var items = [];
    ops.forEach(function (o) {
      if (o.t === 'del') return;
      if (o.t === 'ins') items.push({ chord: newChords[o.j], ins: true });
      else items.push({ chord: newChords[o.j], off: toks[o.i].off, col: toks[o.i].col });
    });
    // тактовая запись («| [Fm] | [Bb] |», «||: … :||») — черты и повтор остаются на месте
    if (/[|%]/.test(text) && isChordOnlyText(text)) {
      var r2 = '', cur2 = 0, prev2 = toks.length ? toks[0].off : 0;
      items.forEach(function (it, n) {
        var off = it.ins ? prev2 : it.off;
        off = Math.max(off, cur2);
        r2 += text.slice(cur2, off) + (it.ins && n > 0 ? ' ' : '') + '[' + it.chord + ']' + (it.ins && n === 0 ? ' ' : '');
        cur2 = off; prev2 = off;
      });
      return r2 + text.slice(cur2);
    }
    if (isChordOnlyText(text)) {
      if (!items.length) return '';
      // строка выровнена над текстом (отступ или пробелы шире одного) — держим колонки; иначе просто через пробел
      var aligned = toks.length && (toks[0].col > 0 || toks.some(function (t, n) { return n > 0 && t.col - toks[n - 1].end > 1; }));
      var out = '';
      items.forEach(function (it) {
        var want = !aligned || it.ins || it.col == null ? out.length + (out.length ? 1 : 0) : it.col;
        var col = Math.max(want, out.length + (out.length ? 1 : 0));
        while (out.length < col) out += ' ';
        out += '[' + it.chord + ']';
      });
      var tail = toks.length ? raw.slice(toks[toks.length - 1].end) : '';
      if (tail.trim()) out += /^\s/.test(tail) ? tail : ' ' + tail;
      return out;
    }
    var prevOff = 0, res = '', cursor = 0;
    items.forEach(function (it, n) {
      var off = it.ins ? (n === 0 ? 0 : nextWordStart(text, prevOff)) : it.off;
      if (it.ins && n === 0 && items[1] && !items[1].ins) off = 0;
      off = Math.max(off, prevOff);
      var gap = it.ins && off >= text.length && text.length && !/\s$/.test(text) && cursor <= off ? ' ' : '';
      res += text.slice(cursor, off) + gap + '[' + it.chord + ']';
      cursor = off; prevOff = off;
    });
    return res + text.slice(cursor);
  }

  // Текст строки исправили (опечатка, замена слова) — аккорды остаются над своими словами.
  // Неизменённые начало и конец строки сохраняют места точно, внутри правки аккорд
  // встаёт пропорционально, на ближайшее начало слова.
  function retextLine(raw, newText) {
    var p = chordTokens(raw), old = p.text.trim(), txt = String(newText || '').trim();
    var lead = p.text.length - p.text.replace(/^\s+/, '').length;
    var max = Math.min(old.length, txt.length), pre = 0, suf = 0;
    while (pre < max && old[pre] === txt[pre]) pre++;
    while (suf < max - pre && old[old.length - 1 - suf] === txt[txt.length - 1 - suf]) suf++;
    var oMid = old.length - pre - suf, nMid = txt.length - pre - suf, prev = 0, out = '', cursor = 0;
    p.tokens.forEach(function (t) {
      var o = Math.max(0, Math.min(old.length, t.off - lead)), at;
      if (o >= old.length - suf) at = o + txt.length - old.length;
      else if (o < pre) at = o;
      else at = snapToWord(txt, pre + Math.round((o - pre) / Math.max(1, oMid) * nMid));
      at = Math.max(prev, Math.min(txt.length, at));
      out += txt.slice(cursor, at) + '[' + t.chord + ']';
      cursor = prev = at;
    });
    return out + txt.slice(cursor);
  }

  // Раскладка строк блока для показа «аккорд над словом».
  // → [{ text, chords: [{chord, at}], repeat }]; строка аккордов над строкой текста
  //   объединяется с ней: аккорд встаёт на начало слова под своей колонкой.
  // Колонка → ближайшее начало слова (аккорд над словом, а не посреди него)
  function snapToWord(txt, col) {
    if (col <= 0) return 0;
    if (col >= txt.length) return txt.length;
    var left = col; while (left > 0 && !/\s/.test(txt[left - 1])) left--;
    if (/\s/.test(txt[col])) left = -1;
    var right = col; while (right < txt.length && !/\s/.test(txt[right])) right++;
    while (right < txt.length && /\s/.test(txt[right])) right++;
    if (right >= txt.length && left < 0) return txt.length;
    if (left < 0) return right;
    if (right >= txt.length) return left;
    return col - left <= right - col ? left : right;
  }
  // колонка аккорда в строке над текстом → позиция в тексте ниже
  function colToAt(txt, col) {
    var c = col + 1; // имя аккорда начинается за «[»
    if (c < txt.length && /\s/.test(txt[c]) && c > 0 && !/\s/.test(txt[c - 1])) c--; // однобуквенное слово («В»)
    return snapToWord(txt, c);
  }
  function chordLines(lines) {
    var out = [];
    lines = lines || [];
    for (var i = 0; i < lines.length; i++) {
      var raw = String(lines[i] || '');
      if (!raw.trim()) continue;
      var p = chordTokens(raw), toks = p.tokens;
      if (!toks.length) { out.push({ text: raw.trim(), chords: [], repeat: 1 }); continue; }
      if (isChordOnlyText(p.text)) {
        var rep = parseLine(raw).repeat, next = lines[i + 1];
        var np = next != null && String(next).trim() ? chordTokens(next) : null;
        // строка аккордов над строкой текста (в тексте могут быть и свои аккорды) — объединяем
        if (rep === 1 && np && !/[|%]/.test(p.text) && !isChordOnlyText(np.text) && !/^\s*\[[^\]]+\]\s*$/.test(next)) {
          var lead = np.text.length - np.text.replace(/^\s+/, '').length;
          var txt = np.text.trim();
          var chords = toks.map(function (t) { return { chord: t.chord, at: colToAt(txt, t.col - lead) }; })
            .concat(np.tokens.map(function (t) { return { chord: t.chord, at: Math.max(0, Math.min(txt.length, t.off - lead)) }; }));
          chords.sort(function (x, y) { return x.at - y.at; });
          out.push({ text: txt, chords: chords, repeat: 1 });
          i++;
          continue;
        }
        out.push({ text: '', chords: toks.map(function (t) { return { chord: t.chord, at: 0 }; }), repeat: rep });
        continue;
      }
      var lead2 = p.text.length - p.text.replace(/^\s+/, '').length;
      var txt2 = p.text.trim();
      out.push({ text: txt2, chords: toks.map(function (t) { return { chord: t.chord, at: Math.max(0, Math.min(txt2.length, t.off - lead2)) }; }), repeat: 1 });
    }
    return out;
  }


  // ─────────────────────── EDITOR OPS (pure) ───────────────────────
  // Путь аккорда: {si, ri, ci}. Все операции возвращают новые квадраты.
  function rowAt(sq, si, ri) { return sq[si] && sq[si].rows[ri]; }

  function setChord(squares, p, val) {
    var s = clone(squares); var r = rowAt(s, p.si, p.ri);
    if (r && p.ci >= 0 && p.ci < r.chords.length && String(val).trim()) r.chords[p.ci] = String(val).trim();
    return normalizeSquares(s);
  }
  function insertChord(squares, p, val) {
    var s = clone(squares);
    if (!String(val || '').trim()) return normalizeSquares(s);
    if (!s.length) { s.push({ repeat: 1, rows: [{ chords: [String(val).trim()], repeat: 1 }] }); return normalizeSquares(s); }
    var sq = s[Math.max(0, Math.min(p.si, s.length - 1))];
    var r = sq.rows[Math.max(0, Math.min(p.ri, sq.rows.length - 1))];
    var ci = p.ci == null ? r.chords.length : Math.max(0, Math.min(p.ci, r.chords.length));
    r.chords.splice(ci, 0, String(val).trim());
    return normalizeSquares(s);
  }
  function removeChord(squares, p) {
    var s = clone(squares); var r = rowAt(s, p.si, p.ri);
    if (r && p.ci >= 0 && p.ci < r.chords.length) r.chords.splice(p.ci, 1);
    return normalizeSquares(s);
  }
  // to.ci — позиция вставки ДО удаления исходного аккорда.
  function moveChord(squares, from, to) {
    var s = clone(squares);
    var src = rowAt(s, from.si, from.ri);
    if (!src || from.ci < 0 || from.ci >= src.chords.length) return normalizeSquares(s);
    var dst = rowAt(s, to.si, to.ri);
    if (!dst) return normalizeSquares(s);
    var chord = src.chords.splice(from.ci, 1)[0];
    var ci = to.ci == null ? dst.chords.length : to.ci;
    if (src === dst && ci > from.ci) ci--;
    ci = Math.max(0, Math.min(ci, dst.chords.length));
    dst.chords.splice(ci, 0, chord);
    return normalizeSquares(s);
  }
  function moveChordAcross(srcSquares, from, dstSquares, to) {
    var src = clone(srcSquares), dst = clone(dstSquares);
    var r = rowAt(src, from.si, from.ri);
    if (!r || from.ci < 0 || from.ci >= r.chords.length) return { src: normalizeSquares(src), dst: normalizeSquares(dst) };
    var chord = r.chords.splice(from.ci, 1)[0];
    return { src: normalizeSquares(src), dst: insertChord(dst, to, chord) };
  }
  // Сдвиг аккорда на 1 позицию влево/вправо; на краю строки — в соседнюю строку.
  function shiftChord(squares, p, dir) {
    var s = clone(squares); var r = rowAt(s, p.si, p.ri);
    if (!r) return { squares: normalizeSquares(s), pos: p };
    var ni = p.ci + dir;
    if (ni >= 0 && ni < r.chords.length) {
      var t = r.chords[p.ci]; r.chords[p.ci] = r.chords[ni]; r.chords[ni] = t;
      return { squares: normalizeSquares(s), pos: { si: p.si, ri: p.ri, ci: ni } };
    }
    // на соседнюю строку (в т.ч. соседний квадрат)
    var flatRows = [];
    s.forEach(function (sq, si) { sq.rows.forEach(function (row, ri) { flatRows.push({ si: si, ri: ri }); }); });
    var idx = flatRows.findIndex(function (f) { return f.si === p.si && f.ri === p.ri; });
    var target = flatRows[idx + dir];
    if (!target || r.chords.length < 2) return { squares: normalizeSquares(s), pos: p };
    var chord = r.chords.splice(p.ci, 1)[0];
    var tr = s[target.si].rows[target.ri];
    if (dir > 0) tr.chords.unshift(chord); else tr.chords.push(chord);
    return { squares: normalizeSquares(s), pos: { si: target.si, ri: target.ri, ci: dir > 0 ? 0 : tr.chords.length - 1 } };
  }
  // Разрезать строку перед ci → новая строка в том же квадрате.
  function splitRow(squares, p) {
    var s = clone(squares); var sq = s[p.si]; var r = rowAt(s, p.si, p.ri);
    if (!r || p.ci <= 0 || p.ci >= r.chords.length) return normalizeSquares(s);
    var tail = r.chords.splice(p.ci);
    sq.rows.splice(p.ri + 1, 0, { chords: tail, repeat: 1 });
    return normalizeSquares(s);
  }
  function mergeRowUp(squares, si, ri) {
    var s = clone(squares); var sq = s[si];
    if (!sq || ri <= 0 || !sq.rows[ri]) return normalizeSquares(s);
    sq.rows[ri - 1].chords = sq.rows[ri - 1].chords.concat(sq.rows[ri].chords);
    sq.rows.splice(ri, 1);
    return normalizeSquares(s);
  }
  function addRow(squares, si, chords) {
    var s = clone(squares);
    if (!s[si]) { s.push({ repeat: 1, rows: [] }); si = s.length - 1; }
    s[si].rows.push({ chords: toChordArray(chords), repeat: 1 });
    return normalizeSquares(s);
  }
  function addSquare(squares, at, chords) {
    var s = clone(squares);
    var i = at == null ? s.length : Math.max(0, Math.min(at, s.length));
    s.splice(i, 0, { repeat: 1, rows: [{ chords: toChordArray(chords), repeat: 1 }] });
    return normalizeSquares(s);
  }
  function deleteSquare(squares, si) { var s = clone(squares); s.splice(si, 1); return normalizeSquares(s); }
  function duplicateSquare(squares, si) { var s = clone(squares); if (s[si]) s.splice(si + 1, 0, clone(s[si])); return normalizeSquares(s); }
  function setSquareRepeat(squares, si, n) { var s = clone(squares); if (s[si]) s[si].repeat = clampRep(n); return normalizeSquares(s); }
  function setRowRepeat(squares, si, ri, n) {
    var s = clone(squares); var r = rowAt(s, si, ri);
    if (r) {
      if (s[si].rows.length === 1) s[si].repeat = clampRep(n); else r.repeat = clampRep(n);
    }
    return normalizeSquares(s);
  }
  // Отделить строки начиная с ri в отдельный квадрат.
  function splitSquare(squares, si, ri) {
    var s = clone(squares); var sq = s[si];
    if (!sq || ri <= 0 || ri >= sq.rows.length) return normalizeSquares(s);
    if (sq.repeat > 1) { // повторяющуюся группу сначала разворачиваем, чтобы звучание не изменилось
      var unrolled = [];
      for (var i = 0; i < sq.repeat; i++) unrolled.push.apply(unrolled, clone(sq.rows));
      sq.rows = unrolled; sq.repeat = 1;
    }
    var tail = sq.rows.splice(ri);
    s.splice(si + 1, 0, { repeat: 1, rows: tail });
    return normalizeSquares(s);
  }
  function mergeSquareDown(squares, si) {
    var s = clone(squares);
    if (!s[si] || !s[si + 1]) return normalizeSquares(s);
    var a = s[si], b = s[si + 1];
    // повтор квадрата из одной строки остаётся повтором строки: «Am F ×4» + «C G» → «(Am F ×4 | C G)»
    var flat = function (sq) {
      if (sq.rows.length === 1) return [{ chords: sq.rows[0].chords, repeat: clampRep(sq.repeat * clampRep(sq.rows[0].repeat)) }];
      var rows = [];
      for (var i = 0; i < sq.repeat; i++) rows.push.apply(rows, clone(sq.rows));
      return rows;
    };
    s.splice(si, 2, { repeat: 1, rows: flat(a).concat(flat(b)) });
    return normalizeSquares(s);
  }
  // Повторный авто-анализ того, что пользователь уже набрал (не меняя звучание).
  function recompress(squares) {
    var seq = [], bounds = []; // границы строк сохраняем: по ним квадрат делится на строки
    expandSlots(squares || []).forEach(function (x) { if (x.ci === 0) bounds.push(seq.length); seq.push(x.chord); });
    return analyzeSequence(seq, bounds);
  }

  // ─────────────────────── MUSIC HELPERS ───────────────────────
  var FLAT_KEYS = { F: 1, Bb: 1, Eb: 1, Ab: 1, Db: 1, Gb: 1, Dm: 1, Gm: 1, Cm: 1, Fm: 1, Bbm: 1, Ebm: 1, 'A#': 1, 'D#': 1, 'G#': 1 };
  function preferredNotation(key) { return FLAT_KEYS[key] ? 'flat' : 'sharp'; }
  function diatonicChords(key, notation) {
    var p = splitRoot(String(key || 'C'));
    if (!p) return [];
    var minor = /^m(?!aj)/.test(p.rest);
    var root = NOTES_SHARP.indexOf(normalizeNote(p.root));
    if (root < 0) return [];
    var nt = notation || preferredNotation(key);
    var names = nt === 'flat' ? NOTES_FLAT : NOTES_SHARP;
    var steps = minor ? [[0, 'm'], [3, ''], [5, 'm'], [7, 'm'], [7, ''], [8, ''], [10, ''], [7, '7']]
                      : [[0, ''], [2, 'm'], [4, 'm'], [5, ''], [7, ''], [9, 'm'], [7, '7'], [10, '']];
    var seen = {}, out = [];
    steps.forEach(function (st) { var c = (st[0] === 10 && !minor && root === 0 ? 'Bb' : names[(root + st[0]) % 12]) + st[1]; if (!seen[c]) { seen[c] = 1; out.push(c); } });
    return out;
  }

  // ─────────────────────── ТОНАЛЬНОСТЬ И СТУПЕНИ ───────────────────────
  function noteIdx(n) { return NOTES_SHARP.indexOf(normalizeNote(n)); }
  // Аккорд → { root: 0..11, q: 'maj'|'m'|'dim'|'any', bass: 0..11|null }
  function chordInfo(c) {
    c = String(c || '').trim();
    var bass = null, slash = c.lastIndexOf('/');
    if (slash > 0 && /^[A-H](#|b)?$/.test(c.slice(slash + 1))) { bass = noteIdx(c.slice(slash + 1)); c = c.slice(0, slash); }
    var p = splitRoot(c); if (!p) return null;
    var r = noteIdx(p.root); if (r < 0) return null;
    var rest = p.rest, q;
    if (/^(dim|°|o(?!\w)|m7b5|m7-5|ø)/.test(rest)) q = 'dim';
    else if (/^(m|min)(?!aj)/.test(rest)) q = 'm';
    else if (/^(sus|5$|5\b|no3)/.test(rest)) q = 'any';
    else q = 'maj';
    return { root: r, q: q, rest: rest, bass: bass };
  }
  // Ожидаемое качество аккорда на ступени (полутона от тоники)
  var MAJ_DIA = { 0: 'maj', 2: 'm', 4: 'm', 5: 'maj', 7: 'maj', 9: 'm', 11: 'dim' };
  var MIN_DIA = { 0: 'm', 2: 'dim', 3: 'maj', 5: 'm', 7: 'm', 8: 'maj', 10: 'maj' };
  // Частые «чужие» аккорды: в мажоре ♭VII, iv, ♭VI, II (V/V), III (V/vi); в миноре V (гармонический), IV (дорийский)
  var MAJ_BORROW = { '10maj': 0.4, '5m': 0.3, '8maj': 0.3, '3maj': 0.2, '2maj': 0.25, '4maj': 0.3, '9maj': 0.2, '0m': 0.1 };
  var MIN_BORROW = { '7maj': 1, '5maj': 0.3, '11dim': 0.5, '0maj': 0.2, '1maj': 0.1 };
  function scoreKey(infos, t, minor) {
    var dia = minor ? MIN_DIA : MAJ_DIA, bor = minor ? MIN_BORROW : MAJ_BORROW;
    var tonicQ = minor ? 'm' : 'maj', s = 0;
    infos.forEach(function (x, i) {
      var iv = (x.root - t + 12) % 12, exp = dia[iv];
      if (exp && (x.q === exp || x.q === 'any' || (exp === 'dim' && x.q === 'm'))) {
        s += 1;
        if (iv === 0) s += 0.6; else if (iv === 7 || iv === 5) s += 0.15;
      } else if (bor[iv + x.q] != null) s += bor[iv + x.q] - 0.3;
      else if (x.q === 'any' && (bor[iv + 'maj'] != null || bor[iv + 'm'] != null)) s += 0;
      else s -= 1;
      // органный пункт на тонике в басу (F/C в C) — признак тоники
      if (x.bass != null && iv !== 0 && (x.bass - t + 12) % 12 === 0) s += 0.3;
      // каденции: V→I, IV→I, ♭VII→I (тоника в основном виде, не квартсекстаккорд)
      var prev = infos[i - 1];
      if (prev && iv === 0 && (x.q === tonicQ || x.q === 'any') && (x.bass == null || x.bass === x.root)) {
        var pv = (prev.root - t + 12) % 12;
        if (pv === 7) s += 0.6; else if (pv === 5 || pv === 10) s += 0.25;
      }
    });
    function isTonic(x) { return x && (x.root - t + 12) % 12 === 0 && (x.q === tonicQ || x.q === 'any'); }
    if (isTonic(infos[0])) s += 1.8;
    if (isTonic(infos[infos.length - 1])) s += 1.2;
    if (!minor) s += 0.3; // в песнях чаще мажор
    return s;
  }
  // Тональность по аккордам: { key: 'G'|'Em', ranked: [{key, score}], confidence: 0..1 }
  function detectKey(chords, notation) {
    var infos = (chords || []).map(chordInfo).filter(Boolean);
    if (!infos.length) return null;
    var useFlat = notation === 'flat' || (notation !== 'sharp' && (chords || []).filter(function (c) { return /^[A-H]b/.test(c); }).length > (chords || []).filter(function (c) { return /^[A-H]#/.test(c); }).length);
    var ranked = [];
    for (var t = 0; t < 12; t++) for (var mi = 0; mi < 2; mi++) {
      ranked.push({ t: t, minor: !!mi, score: scoreKey(infos, t, !!mi) });
    }
    ranked.sort(function (a, b) { return b.score - a.score; });
    var names = useFlat ? NOTES_FLAT : NOTES_SHARP;
    ranked.forEach(function (r) { r.key = names[r.t] + (r.minor ? 'm' : ''); });
    var best = ranked[0], other = null;
    for (var k = 1; k < ranked.length; k++) {
      var rel = best.minor ? (ranked[k].t === (best.t + 3) % 12 && !ranked[k].minor) : (ranked[k].t === (best.t + 9) % 12 && ranked[k].minor);
      if (!rel) { other = ranked[k]; break; }
    }
    var conf = other ? Math.max(0, Math.min(1, (best.score - other.score) / Math.max(1, infos.length))) : 1;
    return { key: best.key, ranked: ranked.map(function (r) { return { key: r.key, score: r.score }; }), confidence: conf };
  }
  // Оценка конкретной тональности (для проверки тональности, указанной пользователем)
  function keyScore(chords, key) {
    var ki = chordInfo(key); if (!ki) return -Infinity;
    var infos = (chords || []).map(chordInfo).filter(Boolean);
    return scoreKey(infos, ki.root, ki.q === 'm');
  }
  // Нэшвиллская система: аккорд → ступень относительно тональности.
  // minorFrom: 'tonic' — минор от 1 (Am в Am = 1m), 'relative' — от параллельного мажора (Am в Am = 6m)
  var DEG_MAJ = ['1', '♭2', '2', '♭3', '3', '4', '♯4', '5', '♭6', '6', '♭7', '7'];
  var DEG_MIN = ['1', '♭2', '2', '3', '♯3', '4', '♯4', '5', '6', '♯6', '7', '♯7'];
  function degreeOf(semi, table) { return table[(semi % 12 + 12) % 12]; }
  function chordToDegree(chord, key, minorFrom) {
    var ki = chordInfo(key), x = chordInfo(chord);
    if (!ki || !x) return String(chord);
    var t = ki.root, table = DEG_MAJ;
    if (ki.q === 'm') { if (minorFrom === 'relative') t = (t + 3) % 12; else table = DEG_MIN; }
    var rest = x.rest.replace(/^min(?!aj)/, 'm');
    return degreeOf(x.root - t, table) + rest + (x.bass != null ? '/' + degreeOf(x.bass - t, table) : '');
  }
  // Модуляции: тональность каждого блока (смена тональности — когда аккорды блока
  // явно лучше ложатся в другую тональность). chordsByBlock: [[аккорды блока]], songKey: 'G'
  function blockKeysOf(chordsByBlock, songKey) {
    var cur = songKey, out = [];
    function fit(ch, k) { return keyScore(ch, k) / ch.length; }
    function sameScale(a, b) {
      var x = chordInfo(a), y = chordInfo(b); if (!x || !y) return false;
      return (x.root + (x.q === 'm' ? 3 : 0)) % 12 === (y.root + (y.q === 'm' ? 3 : 0)) % 12;
    }
    (chordsByBlock || []).forEach(function (ch) {
      ch = (ch || []).filter(function (c) { return chordInfo(c); });
      if (ch.length >= 3) {
        var fc = fit(ch, cur);
        if (fc < 0.75) {
          var d = detectKey(ch), best = d.key;
          // модуляция сохраняет лад песни: F#m после G → A (параллельный мажор)
          var bi = chordInfo(best), si = chordInfo(songKey);
          if (bi && si && (bi.q === 'm') !== (si.q === 'm')) {
            var names = /b/.test(best) ? NOTES_FLAT : NOTES_SHARP;
            best = bi.q === 'm' ? names[(bi.root + 3) % 12] : names[(bi.root + 9) % 12] + 'm';
          }
          if (!sameScale(best, cur)) {
            if (cur !== songKey && fit(ch, songKey) >= fit(ch, best) - 0.2) cur = songKey;
            else if (fit(ch, best) >= fc + 0.5) cur = best;
          }
        }
      }
      out.push(cur);
    });
    return out;
  }
  function isDegree(c) { return /^[♭♯#b]?[1-7](?![0-9])/.test(String(c || '')); }

  // ─────────────────────── RENDER ───────────────────────
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  // Аккорд: корень (+m) крупно, расширения (7, sus4, maj7…) — индексом, бас — как есть
  function chordHtml(c) {
    var m = /^([A-H](?:#|b)?(?:m(?!aj))?)(.*?)(\/[A-H](?:#|b)?)?$/.exec(c) ||
      /^([♭♯]?[1-7](?:m(?!aj))?)(.*?)(\/[♭♯]?[1-7])?$/.exec(c);
    if (!m || !m[2]) return esc(c);
    return esc(m[1]) + '<sub>' + esc(m[2]) + '</sub>' + (m[3] ? esc(m[3]) : '');
  }
  // Квадрат = такты с тактовыми чертами; повтор — реприза и крупное ×N
  function squaresToHtml(squares, opts) {
    var letters = opts && opts.letters, colors = (opts && opts.colors) || {};
    return (squares || []).map(function (sq, si) {
      var cols = 1;
      sq.rows.forEach(function (r) { cols = Math.max(cols, r.chords.length); });
      var multi = sq.rows.length > 1;
      var map = (opts && opts.map) || function (c) { return c; };
      var rows = sq.rows.map(function (r) {
        return '<div class="cs-row">' + r.chords.map(function (c) { return '<span class="chord-badge cs-bar">' + chordHtml(map(c)) + '</span>'; }).join('') +
          (r.repeat > 1 ? '<span class="cs-row-rep">×' + r.repeat + '</span>' : '') + '</div>';
      }).join('');
      var sig = squareSig(sq), letter = letters ? letters[sig] : '';
      return '<div class="cs-square' + (multi ? ' cs-multi' : '') + (sq.repeat > 1 ? ' cs-repeated' : '') + '" data-si="' + si + '">' +
        (letter ? '<span class="cs-letter" data-c="' + (colors[sig] != null ? colors[sig] : 0) + '" title="Квадрат ' + letter + '">' + letter + '</span>' : '') +
        '<div class="cs-rows" style="--cols:' + cols + '">' + rows + '</div>' +
        (sq.repeat > 1 ? '<div class="cs-rep">×' + sq.repeat + '</div>' : '') + '</div>';
    }).join('');
  }

  return {
    CHORD_RE: CHORD_RE, NOTES_SHARP: NOTES_SHARP, NOTES_FLAT: NOTES_FLAT,
    isChord: isChord, isBlockLabel: isBlockLabel, normalizeNote: normalizeNote,
    bareChordLine: bareChordLine, bareLabelLine: bareLabelLine, normalizeLyrics: normalizeLyrics,
    squareSig: squareSig, songChart: songChart, romanName: romanName,
    transposeChord: transposeChord, chordKey: chordKey, chordEq: chordEq,
    chordInfo: chordInfo, chordHtml: chordHtml, detectKey: detectKey, keyScore: keyScore, chordToDegree: chordToDegree, isDegree: isDegree, blockKeysOf: blockKeysOf,
    parseLine: parseLine, TAIL_REPEAT_RE: TAIL_REPEAT_RE, blockSequence: blockSequence, compressKeys: compressKeys, splitRows: splitRows, tidySquares: tidySquares,
    analyzeBlock: analyzeBlock, analyzeSequence: analyzeSequence, squaresFromRows: squaresFromRows,
    normalizeSquares: normalizeSquares, expandSquares: expandSquares, normalizeEntry: normalizeEntry,
    makeEntry: makeEntry, transposeSquares: transposeSquares, entrySquaresAt: entrySquaresAt,
    baseLabel: baseLabel, genericLabel: genericLabel, blockKeys: blockKeys,
    resolveLayout: resolveLayout, remapLayout: remapLayout, compactLayout: compactLayout,
    parseSquaresText: parseSquaresText, squaresToText: squaresToText,
    parseChordsOnlyText: parseChordsOnlyText, buildLayoutFromText: buildLayoutFromText, layoutToText: layoutToText,
    analyzeSong: analyzeSong, songForm: songForm,
    alignOps: alignOps, projectEdits: projectEdits, projectSlotEdits: projectSlotEdits, reskinSquares: reskinSquares, chordTokens: chordTokens, applyChordsToRaw: applyChordsToRaw, retextLine: retextLine,
    chordLines: chordLines, snapToWord: snapToWord,
    ops: {
      setChord: setChord, insertChord: insertChord, removeChord: removeChord, moveChord: moveChord,
      moveChordAcross: moveChordAcross, shiftChord: shiftChord, splitRow: splitRow, mergeRowUp: mergeRowUp,
      addRow: addRow, addSquare: addSquare, deleteSquare: deleteSquare, duplicateSquare: duplicateSquare,
      setSquareRepeat: setSquareRepeat, setRowRepeat: setRowRepeat, splitSquare: splitSquare,
      mergeSquareDown: mergeSquareDown, recompress: recompress
    },
    normalizeArrangement: normalizeArrangement, defaultArrangement: defaultArrangement, resolveArrangement: resolveArrangement,
    isDefaultArrangement: isDefaultArrangement, uniqueParts: uniqueParts, remapArrangement: remapArrangement, arrOps: arrOps,
    diatonicChords: diatonicChords, preferredNotation: preferredNotation,
    squaresToHtml: squaresToHtml, escapeHtml: esc
  };
});
