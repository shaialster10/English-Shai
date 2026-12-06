// Lenient answer matching for short spoken answers (English and Hebrew)
// and voice-command detection. Pure functions, no DOM.

// Invisible direction / zero-width characters. iPhone Hebrew dictation puts U+200F (RLM) in front of
// the text, which made correct answers and Hebrew commands fail to match.
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\u061C\u00AD\uFEFF]/g;
export const stripInvisible = (s) => String(s || '').replace(INVISIBLE, '');

export function lev(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = new Array(b.length + 1);
  let cur = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

export function sim(a, b) {
  const m = Math.max(a.length, b.length);
  return m === 0 ? 1 : 1 - lev(a, b) / m;
}

// ---------------------------------------------------------------- English

const EN_NUMS = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6',
  seven: '7', eight: '8', nine: '9', ten: '10', thirty: '30',
};

// Words that carry no answer content ("it's an accrual", "um, the accrual").
const EN_FILLER = new Set([
  'um', 'umm', 'uh', 'uhh', 'er', 'erm', 'ah', 'hmm', 'mm', 'oh', 'okay', 'ok',
  'the', 'a', 'an', 'to', 'its', 'it', 'is', 'i', 'think', 'maybe', 'so', 'well',
  'like', 'answer', 'yes', 'yeah', 'please', 'say', 'would', 'be', 'that', 'thats',
  'you', 'call', 'called', 'word', 'english', 'in',
]);

export function normEn(s) {
  return stripInvisible(s)
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/&/g, ' and ')
    .replace(/[-_/.,;:!?()"]/g, ' ')
    .replace(/'s\b/g, 's')
    .replace(/'/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => EN_NUMS[t] || t)
    .join(' ');
}

export function stemEn(w) {
  if (w.length <= 3) return w;
  let s = w;
  if (s.length > 5 && s.endsWith('ies')) s = s.slice(0, -3) + 'y';
  else if (s.length > 5 && s.endsWith('ing')) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith('ed')) s = s.slice(0, -2);
  else if (s.length > 4 && s.endsWith('es')) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) s = s.slice(0, -1);
  if (s.length > 4 && s.endsWith('e')) s = s.slice(0, -1);
  return s;
}

// Rough phonetic key so that "a cruel" ~ "accrual", "principle" ~ "principal".
export function phonEn(s) {
  let x = s.replace(/[^a-z]/g, '');
  if (!x) return '';
  x = x
    .replace(/tion/g, 'shn').replace(/sion/g, 'shn')
    .replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/c(?=[eiy])/g, 's').replace(/c/g, 'k')
    .replace(/q/g, 'k').replace(/x/g, 'ks').replace(/z/g, 's').replace(/dg/g, 'j')
    .replace(/gh/g, '').replace(/^kn/, 'n').replace(/^wr/, 'r').replace(/sh/g, 'S')
    .replace(/th/g, 'T').replace(/v/g, 'f').replace(/d(?=$)/, 't');
  const first = /[aeiouy]/.test(x[0]) ? 'A' : x[0];
  const rest = x.slice(1).replace(/[aeiouyhw]/g, '').replace(/(.)\1+/g, '$1');
  return (first + rest).replace(/(.)\1+/g, '$1');
}

function contentTokensEn(s) {
  return normEn(s).split(' ').filter((t) => t && !EN_FILLER.has(t));
}

function containsSeq(hay, needle) {
  if (!needle.length || needle.length > hay.length) return false;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

function fuzzyThreshold(len) {
  if (len >= 9) return 0.8;
  if (len >= 6) return 0.78;
  return 0.99; // short words: exact (or phonetic) only
}

const EN_NEG = new Set(['non', 'not', 'no', 'un']);

function negMismatch(a, b, neg) {
  for (const t of a) if (neg.has(t) && !b.includes(t)) return true;
  for (const t of b) if (neg.has(t) && !a.includes(t)) return true;
  return false;
}

/** Compare a spoken transcript with one English target. Returns 'exact' | 'contained' | 'fuzzy' | null. */
export function compareEn(spoken, target) {
  const st = contentTokensEn(spoken);
  const tt = contentTokensEn(target);
  if (!st.length || !tt.length) return null;
  const ss = st.map(stemEn), ts = tt.map(stemEn);
  if (ss.join(' ') === ts.join(' ') || ss.join('') === ts.join('')) return 'exact';
  if (negMismatch(st, tt, EN_NEG)) return null; // "non current" is not "current"
  if (containsSeq(ss, ts)) return 'contained';
  // Sliding windows over the transcript (ASR may split or merge words).
  const tj = tt.join('');
  const thr = fuzzyThreshold(tj.length);
  const tPh = phonEn(tj);
  for (let w = Math.max(1, tt.length - 1); w <= tt.length + 1; w++) {
    for (let i = 0; i + w <= st.length; i++) {
      const win = st.slice(i, i + w).join('');
      if (sim(win, tj) >= thr) return 'fuzzy';
      if (tPh.length >= 3 && phonEn(win) === tPh) return 'fuzzy';
    }
  }
  return null;
}

const enTargets = (it) => [it.word, ...(it.en_alt || [])];

/** True when the utterance is exactly another item's answer (e.g. "bank reconciliation" for "reconciliation"). */
function isOtherItemEn(alt, item, bank) {
  if (!bank) return false;
  for (const o of bank) {
    if (o.id === item.id) continue;
    for (const t of enTargets(o)) if (compareEn(alt, t) === 'exact') return true;
  }
  return false;
}

/**
 * Best match of any ASR alternative against the item's English answers.
 * @param {string[]} alts ASR alternatives
 * @param {object} item word item
 * @param {object[]} [bank] all items, to reject answers that are a different term
 */
export function matchEnglish(alts, item, bank) {
  const targets = enTargets(item);
  for (const a of alts) for (const t of targets) {
    if (compareEn(a, t) === 'exact') return { ok: true, quality: 'exact', heard: a };
  }
  for (const a of alts) {
    for (const t of targets) {
      const r = compareEn(a, t);
      if (!r) continue;
      if (isOtherItemEn(a, item, bank)) break;
      return { ok: true, quality: r === 'contained' ? 'exact' : 'fuzzy', heard: a };
    }
  }
  return { ok: false, heard: alts[0] || '' };
}

// ---------------------------------------------------------------- Hebrew

const FINALS = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };

export function normHe(s) {
  return stripInvisible(s)
    .replace(/[֑-ׇ]/g, '') // niqqud and cantillation
    .replace(/[ךםןףץ]/g, (c) => FINALS[c])
    .replace(/[׳״"'`.,;:!?()\-–—/]/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const HE_STOP = new Set([
  'של', 'את', 'על', 'עם', 'או', 'זה', 'זאת', 'זו', 'כמו', 'אני', 'חושב', 'חושבת', 'אולי',
  'כלומר', 'יעני', 'אממ', 'אמ', 'אה', 'טוב', 'נו', 'כן', 'פירושו', 'הפירוש', 'זאתומרת',
  'זהו', 'בעצם', 'בעברית', 'משהו', 'בערך',
].map((w) => normHe(w)));
const HE_PREFIX2 = ['וה', 'וב', 'ול', 'ומ', 'וש', 'שה', 'מה', 'לה', 'בה', 'כש', 'שב', 'של', 'שמ', 'וכ'];
const HE_PREFIX1 = ['ו', 'ה', 'ב', 'ל', 'מ', 'ש', 'כ'];
const HE_NEG = new Set(['לא', 'בלתי', 'אינו', 'אינה', 'אינם', 'אינן', 'שאינו', 'שאינה', 'שאינם', 'שאינן', 'ללא', 'אי'].map((w) => normHe(w)));

// Hebrew is ambiguous without vowels, so token matching allows only ONE light change per side:
// a grammatical prefix (ו/ה/ב/ל/מ/ש/כ), or plural/construct -> base. Never both, and never on both sides.
// (הפרש ≠ הפרשה, פחת ≠ הפחתות, פתיחה ≠ פתוחה, שכר ≠ שוכר.)
function heSuffixForms(b) {
  const out = new Set([b]);
  if (b.length >= 5 && b.endsWith('יות')) out.add(b.slice(0, -3) + 'ות');
  if (b.length >= 4 && b.endsWith('ות')) {
    const r = b.slice(0, -2);
    out.add(r + 'ה');
    out.add(r + 'ת');
    if (r.length <= 3) out.add(r); // חובות -> חוב, but הפרשות must not become הפרש
  }
  if (b.length >= 4 && b.endsWith('ימ')) out.add(b.slice(0, -2));
  if (b.length >= 4 && b.endsWith('י')) out.add(b.slice(0, -1));
  if (b.length >= 3 && b.endsWith('ת')) out.add(b.slice(0, -1) + 'ה');
  return out;
}

function hePrefixStripped(t) {
  const out = new Set();
  for (const p of HE_PREFIX2) if (t.startsWith(p) && t.length - p.length >= 3) out.add(t.slice(p.length));
  for (const p of HE_PREFIX1) if (t.startsWith(p) && t.length - p.length >= 3) out.add(t.slice(p.length));
  return out;
}

// Plene vs. defective spelling: "ביטחון" ~ "בטחון" (only vav/yod deleted, the shorter word has 4+ letters).
function heVowelVariant(a, b) {
  const [l, s] = a.length >= b.length ? [a, b] : [b, a];
  if (s.length < 4 || l === s) return false;
  let j = 0;
  for (let i = 0; i < l.length; i++) {
    if (j < s.length && l[i] === s[j]) j++;
    else if (l[i] !== 'ו' && l[i] !== 'י') return false;
  }
  return j === s.length;
}

function heTokenMatch(a, b) {
  if (a === b) return true;
  const fa = heSuffixForms(a), fb = heSuffixForms(b);
  for (const x of fa) if (fb.has(x)) return true;
  for (const x of hePrefixStripped(a)) if (x === b || fb.has(x)) return true;
  for (const y of hePrefixStripped(b)) if (y === a || fa.has(y)) return true;
  if (heVowelVariant(a, b)) return true;
  return Math.min(a.length, b.length) >= 6 && a[0] === b[0] && sim(a, b) >= 0.85;
}

function heContent(s) {
  return normHe(s).split(' ').filter((t) => t && !HE_STOP.has(t));
}

/** Compare a spoken Hebrew transcript with one accepted answer: 'exact' | 'covered' | 'fuzzy' | null. */
export function compareHe(spoken, target) {
  const st = heContent(spoken);
  const tt = heContent(target);
  if (!st.length || !tt.length) return null;
  if (negMismatch(st, tt, HE_NEG)) return null;
  if (st.join(' ') === tt.join(' ')) return 'exact';
  const used = new Set();
  let hit = 0;
  for (const t of tt) {
    const k = st.findIndex((x, i) => !used.has(i) && heTokenMatch(x, t));
    if (k >= 0) { used.add(k); hit++; }
  }
  if (hit === tt.length) return st.length === tt.length ? 'exact' : 'covered';
  if (tt.length >= 3 && hit >= Math.ceil(tt.length * 0.67)) return 'fuzzy';
  return null;
}

const heTargets = (it) => [it.he, ...(it.he_alt || [])];

function isOtherItemHe(alt, item, bank) {
  if (!bank) return false;
  const mine = heTargets(item);
  for (const o of bank) {
    if (o.id === item.id) continue;
    for (const t of heTargets(o)) {
      if (compareHe(alt, t) === 'exact' && !mine.some((m) => compareHe(alt, m) === 'exact')) return true;
    }
  }
  return false;
}

export function matchHebrew(alts, item, bank) {
  const targets = heTargets(item);
  for (const a of alts) for (const t of targets) {
    if (compareHe(a, t) === 'exact') return { ok: true, quality: 'exact', heard: a };
  }
  for (const a of alts) {
    for (const t of targets) {
      const r = compareHe(a, t);
      if (!r) continue;
      if (isOtherItemHe(a, item, bank)) break;
      return { ok: true, quality: r === 'covered' ? 'exact' : 'fuzzy', heard: a };
    }
  }
  return { ok: false, heard: alts[0] || '' };
}

/**
 * True when the transcript is a fragment of a multi-word accepted answer: some of its words are
 * there and nothing else (e.g. "שנצברה" for "הוצאה שנצברה", "bond" for "performance bond").
 * Used to ask again instead of marking a cut-off answer wrong.
 */
export function isPartialAnswer(alts, item, lang) {
  const targets = lang === 'he' ? heTargets(item) : enTargets(item);
  for (const a of alts) {
    const st = lang === 'he' ? heContent(a) : contentTokensEn(a).map(stemEn);
    if (!st.length) continue;
    for (const t of targets) {
      const tt = lang === 'he' ? heContent(t) : contentTokensEn(t).map(stemEn);
      if (tt.length < 2 || st.length >= tt.length) continue;
      const eq = lang === 'he' ? heTokenMatch : (x, y) => x === y;
      if (st.every((x) => tt.some((y) => eq(x, y)))) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- Commands

export const COMMANDS = {
  repeat: ['repeat', 'repeat that', 'repeat please', 'say again', 'say that again', 'again', 'one more time',
    'come again', 'pardon', 'sorry what', 'what', 'חזור', 'תחזור', 'חזור שוב', 'שוב', 'עוד פעם', 'עוד הפעם',
    'מה', 'סליחה', 'ריפיט'],
  skip: ['skip', 'skip it', 'skip this', 'skip this one', 'next', 'next one', 'pass', 'דלג', 'תדלג', 'הבא',
    'הלאה', 'סקיף', 'נקסט', 'פאס'],
  hint: ['hint', 'a hint', 'give me a hint', 'hint please', 'clue', 'help', 'help me', 'רמז', 'תן רמז',
    'תן לי רמז', 'רמז בבקשה', 'עזרה', 'הינט'],
  pause: ['pause', 'stop', 'hold on', 'pause please', 'pause it', 'עצור', 'תעצור', 'הפסק', 'תפסיק', 'השהה',
    'השהיה', 'פאוז', 'סטוף'],
  dontknow: ['i dont know', 'dont know', 'i do not know', 'no idea', 'i have no idea', 'not sure', 'im not sure',
    'i forgot', 'forgot', 'i dont remember', 'לא יודע', 'לא יודעת', 'אין לי מושג', 'שכחתי', 'לא זוכר',
    'לא זוכרת', 'איי דונט נואו', 'דונט נואו'],
  wait: ['wait', 'one second', 'one moment', 'just a second', 'give me a second', 'wait a second', 'רגע',
    'שנייה', 'שניה', 'חכה', 'רגע אחד', 'רק רגע'],
  slower: ['slower', 'slow down', 'more slowly', 'slower please', 'לאט', 'יותר לאט', 'לאט יותר', 'תאט'],
  normal: ['normal', 'normal speed', 'faster', 'רגיל', 'קצב רגיל', 'מהר יותר', 'יותר מהר'],
  timeleft: ['how much time left', 'how much time is left', 'time left', 'how long left', 'how much is left',
    'how much left', 'כמה נשאר', 'כמה זמן נשאר'],
  finish: ['finish', 'end session', 'stop session', 'finish session', 'quit', 'end', 'סיים', 'סיום', 'לסיים',
    'סיים סשן', 'סיימנו'],
  flag: ['flag', 'flag it', 'flag this', 'mark', 'mark it', 'סמן', 'תסמן', 'סמן את זה'],
  resume: ['continue', 'resume', 'go on', 'go ahead', 'start', 'lets go', 'go', 'play', 'carry on',
    'המשך', 'תמשיך', 'להמשיך', 'ממשיכים', 'קדימה', 'נמשיך'],
  known: ['i know it', 'i know this', 'i know', 'i know that', 'known', 'i know this word', 'i know that one',
    'i know this one', 'אני יודע', 'אני מכיר', 'מכיר', 'יודע', 'אני יודע את זה', 'אני מכיר את זה',
    'מכיר את זה', 'יודע את זה'],
  override: ['i was right', 'i was correct', 'thats what i said', 'i said that', 'i said it', 'i got it right',
    'that was correct', 'that was right', 'correct', 'צדקתי', 'זה מה שאמרתי', 'אמרתי נכון', 'נכון',
    'זה נכון', 'אמרתי את זה'],
};

const POLITE = new Set(['please', 'okay', 'ok', 'um', 'uh', 'so', 'בבקשה', 'אוקיי', 'טוב', 'אממ', 'אה', 'נו']);

function normCmd(s) {
  const he = /[֐-׿]/.test(s);
  const n = he ? normHe(s) : normEn(s);
  return n.split(' ').filter((t) => t && !POLITE.has(t)).join(' ');
}

const CMD_INDEX = Object.fromEntries(
  Object.entries(COMMANDS).map(([k, list]) => [k, new Set(list.map(normCmd))]),
);

/**
 * Detect a voice command. The utterance must be the command itself (not an answer
 * that happens to start with "מה ..."), so we require equality after dropping polite words.
 * @param {string[]} alts ASR alternatives
 * @param {string[]} allowed command names valid in this context
 */
export function detectCommand(alts, allowed) {
  for (const a of alts.slice(0, 2)) {
    const n = normCmd(a);
    if (!n) continue;
    for (const k of allowed) {
      if (CMD_INDEX[k] && CMD_INDEX[k].has(n)) return k;
    }
  }
  return null;
}
