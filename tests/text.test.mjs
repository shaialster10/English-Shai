// Answer matching and command detection with realistic speech-recognition output.
// Run: node tests/text.test.mjs
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { matchEnglish, matchHebrew, detectCommand } from '../js/text.js';

const bank = JSON.parse(readFileSync(new URL('../data/words.json', import.meta.url), 'utf8')).items;
const W = (word) => {
  const it = bank.find((x) => x.word === word);
  assert.ok(it, 'missing item ' + word);
  return it;
};
let n = 0;
const en = (said, word, ok) => {
  n++;
  const r = matchEnglish([said], W(word), bank);
  assert.equal(r.ok, ok, `EN "${said}" for "${word}" expected ${ok}`);
};
const he = (said, word, ok) => {
  n++;
  const r = matchHebrew([said], W(word), bank);
  assert.equal(r.ok, ok, `HE "${said}" for "${word}" expected ${ok}`);
};

// English: accepted variants
en('accrual', 'accrual', true);
en('Um, accrual.', 'accrual', true);
en("it's an accrual", 'accrual', true);
en('accruals', 'accrual', true);
en('Write off', 'write-off', true);
en('writeoff', 'write-off', true);
en('3-way match', 'three-way match', true);
en('the performance bond', 'performance bond', true);
en('Performance bonds', 'performance bond', true);
en('principle', 'principal', true); // homophone: ASR cannot tell them apart
en('VAT', 'VAT', true);
en('V.A.T.', 'VAT', true);
en('to accrue', 'accrue', true);
en('accrued', 'accrue', true);
en('non-controlling interests', 'non-controlling interest', true);
en('noncontrolling interest', 'non-controlling interest', true);
en('right of use asset', 'right-of-use asset', true);
en('receivables', 'accounts receivable', true);
en('Capex', 'capital expenditure', true);
en('impairment loss', 'impairment', true);
en('percentage of completion method', 'percentage of completion', true);
en('subcontractors', 'subcontractor', true);
en('cost overruns', 'cost overrun', true);
en('liquidated damage', 'liquidated damages', true);

// English: rejected (wrong term, opposite, or a different bank item)
en('performance', 'performance bond', false);
en('bid bond', 'performance bond', false);
en('lessor', 'lessee', false);
en('lessee', 'lessor', false);
en('unaudited', 'audited', false);
en('audited', 'unaudited', false);
en('non current liabilities', 'current assets', false);
en('bank reconciliation', 'reconciliation', false);
en('reconciliation', 'bank reconciliation', false);
en('variance analysis', 'variance', false);
en('impairment test', 'impairment', false);
en('deferred tax', 'deferred revenue', false);
en('write-down', 'write-off', false);
en('depreciation', 'amortization', false);
en('qualified opinion', 'unqualified opinion', false);
en('unqualified opinion', 'qualified opinion', false);
en('tax return', 'tax refund', false);
en('something else', 'tender', false);
en('overhead', 'cost overrun', false);

// Hebrew: accepted variants
he('הוצאה שנצברה', 'accrual', true);
he('הוצאות לשלם', 'accrual', true);
he('ערבות ביצוע', 'performance bond', true);
he('ערבות לביצוע', 'performance bond', true);
he('זה ערבות ביצוע', 'performance bond', true);
he('התאמות', 'reconciliation', true);
he('ההפרשה', 'provision', true);
he('בטחון סביר', 'reasonable assurance', true); // defective spelling
he('ביטחון סביר', 'reasonable assurance', true);
he('דוח תזרים מזומנים', 'cash flow statement', true);
he('דוח על תזרימי המזומנים', 'cash flow statement', true);
he('התחייבויות לא שוטפות', 'non-current liabilities', true);
he('נכסים שוטפים', 'current assets', true);
he('מע״מ', 'VAT', true);
he('מעמ', 'VAT', true);
he('עודפים', 'retained earnings', true);
he('חברה בת', 'subsidiary', true);
he('חברות בנות', 'subsidiary', true);
he('פחת', 'depreciation', true);
he('הפחתה', 'amortization', true);
he('ניכוי מס במקור', 'withholding tax', true);
he('ניכוי במקור', 'withholding tax', true);

// Hebrew: rejected
he('ערבות', 'performance bond', false);
he('ערבות מכרז', 'performance bond', false);
he('נכסים לא שוטפים', 'current assets', false);
he('הפרש', 'provision', false);
he('פחת', 'amortization', false);
he('הפחתה', 'depreciation', false);
he('יתרת פתיחה', 'outstanding balance', false);
he('שכר', 'lessee', false);
he('חוכר', 'lessor', false);
he('מחכיר', 'lessee', false);
he('חוות דעת מסויגת', 'unqualified opinion', false);
he('חוות דעת נקייה', 'qualified opinion', false);
he('בקרה פנימית', 'internal audit', false);
he('ביקורת פנים', 'internal control', false);
he('בחינת ירידת ערך', 'impairment', false);
he('משהו אחר לגמרי', 'tender', false);
he('מבוקר', 'unaudited', false);
he('לא מבוקר', 'audited', false);

// Commands
const QUIZ = ['repeat', 'skip', 'hint', 'pause', 'dontknow', 'wait', 'slower', 'normal', 'timeleft', 'finish', 'flag'];
const cmd = (said, expected, allowed = QUIZ) => {
  n++;
  assert.equal(detectCommand([said], allowed), expected, `command "${said}"`);
};
cmd('repeat', 'repeat');
cmd('Repeat.', 'repeat');
cmd('Repeat please', 'repeat');
cmd('skip', 'skip');
cmd('Skip it', 'skip');
cmd('hint', 'hint');
cmd('pause', 'pause');
cmd("I don't know", 'dontknow');
cmd('I don’t know.', 'dontknow');
cmd('I do not know', 'dontknow');
cmd('לא יודע', 'dontknow');
cmd('חזור', 'repeat');
cmd('דלג', 'skip');
cmd('רמז', 'hint');
cmd('עצור', 'pause');
cmd('מה הוצאה שנצברה', null); // an answer that starts with "מה" is not "repeat"
cmd('accrual', null);
cmd('flag', 'flag');
cmd('סיים', 'finish');
cmd('how much time is left', 'timeleft');
cmd('continue', 'resume', ['resume', 'finish']);
cmd('המשך', 'resume', ['resume', 'finish']);
cmd('I know it', 'known', ['known', 'repeat', 'skip']);
cmd("I don't know", null, ['known', 'repeat', 'skip']);
cmd('I was right', 'override', ['override', 'pause', 'finish']);
cmd('צדקתי', 'override', ['override', 'pause', 'finish']);

// iPhone Hebrew dictation puts an invisible right-to-left mark (U+200F) in front of the text.
// Real transcripts from a drive log:
he('\u200Fחריגה בעלויות', 'cost overrun', true);
he('\u200Fחריגה', 'variance', true);
he('\u200Fהוצאה שנצברה', 'accrual', true);
he('\u200F\u200Fערבות ביצוע\u200F', 'performance bond', true);
he('\u200Fמשהו אחר לגמרי', 'tender', false);
en('\u200Eaccrual', 'accrual', true);
cmd('\u200Fלא יודע', 'dontknow');
cmd('\u200Fחזור', 'repeat');
cmd('\u200Fצדקתי', 'override', ['override', 'pause', 'finish']);
cmd('\u200Fהמשך', 'resume', ['resume', 'finish']);

console.log(`text tests OK (${n} checks)`);
