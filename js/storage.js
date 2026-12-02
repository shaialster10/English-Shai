// Progress and settings live in the browser (localStorage). Saved after every item.

const KEY = 'english-drive.progress.v1';
const SKEY = 'english-drive.settings.v1';

export const DEFAULT_SETTINGS = {
  sessionMin: 45,
  newPerDay: 15,
  answerWindowMs: 7000,
  sessionKind: 'auto', // auto | morning | evening
  rate: 1,
  retention: 0.9,
  sounds: true,
  turnCue: true, // short tone when the mic opens
  speakDelayMs: 700, // pause between closing the mic and speaking (stops the first words being cut)
  voiceQ: '',
  voiceA: '',
  voiceHe: '',
  mediaKeys: false, // experimental: steering-wheel / media buttons
};

function readJSON(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function createStore() {
  let progress = readJSON(KEY) || {};
  progress.items ||= {};
  let lastError = null;
  return {
    get progress() { return progress; },
    get lastError() { return lastError; },
    save() {
      try {
        localStorage.setItem(KEY, JSON.stringify(progress));
        lastError = null;
      } catch (e) {
        lastError = e;
        // Storage full: drop the oldest log entries and try again.
        if (progress.log && progress.log.length > 500) {
          progress.log = progress.log.slice(-500);
          try { localStorage.setItem(KEY, JSON.stringify(progress)); lastError = null; } catch { /* give up */ }
        }
      }
    },
    exportText() {
      return JSON.stringify({ app: 'english-drive', version: 1, exportedAt: new Date().toISOString(), progress, settings: loadSettings() }, null, 1);
    },
    importText(text) {
      const data = JSON.parse(text);
      if (!data || data.app !== 'english-drive' || !data.progress) throw new Error('קובץ גיבוי לא תקין');
      localStorage.setItem(KEY, JSON.stringify(data.progress));
      if (data.settings) localStorage.setItem(SKEY, JSON.stringify(data.settings));
    },
    reset() {
      localStorage.removeItem(KEY);
      progress = { items: {} };
    },
  };
}

export function loadSettings() {
  return { ...DEFAULT_SETTINGS, ...(readJSON(SKEY) || {}) };
}

export function saveSettings(s) {
  try { localStorage.setItem(SKEY, JSON.stringify(s)); } catch { /* ignore */ }
}
