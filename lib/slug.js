'use strict';

// FS-FMT-2: Cyrillic transliteration (Ukrainian national standard, KMU 2010,
// plus the Russian-only letters), lowercase ASCII, digits and hyphens, max 48.

const MAX_SLUG = 48;

// [initial form, in-word form]
const UK = {
  а: ['a', 'a'], б: ['b', 'b'], в: ['v', 'v'], г: ['h', 'h'], ґ: ['g', 'g'],
  д: ['d', 'd'], е: ['e', 'e'], є: ['ye', 'ie'], ж: ['zh', 'zh'], з: ['z', 'z'],
  и: ['y', 'y'], і: ['i', 'i'], ї: ['yi', 'i'], й: ['y', 'i'], к: ['k', 'k'],
  л: ['l', 'l'], м: ['m', 'm'], н: ['n', 'n'], о: ['o', 'o'], п: ['p', 'p'],
  р: ['r', 'r'], с: ['s', 's'], т: ['t', 't'], у: ['u', 'u'], ф: ['f', 'f'],
  х: ['kh', 'kh'], ц: ['ts', 'ts'], ч: ['ch', 'ch'], ш: ['sh', 'sh'],
  щ: ['shch', 'shch'], ь: ['', ''], ю: ['yu', 'iu'], я: ['ya', 'ia'],
  ъ: ['', ''], ы: ['y', 'y'], э: ['e', 'e'], ё: ['yo', 'io'], ў: ['u', 'u'], 'ʼ': ['', ''], "'": ['', '']
};

function transliterate(text) {
  const chars = Array.from(String(text).normalize('NFC'));
  let out = '';
  for (let i = 0; i < chars.length; i += 1) {
    const lower = chars[i].toLowerCase();
    const map = UK[lower];
    if (!map) {
      out += lower;
      continue;
    }
    const prev = i > 0 ? chars[i - 1].toLowerCase() : '';
    const initial = i === 0 || !/[\p{L}'ʼ]/u.test(prev);
    // "зг" is written "zgh" to keep it distinct from "ж".
    if (lower === 'г' && prev === 'з') {
      out += 'gh';
      continue;
    }
    out += initial ? map[0] : map[1];
  }
  return out;
}

function slugify(text, fallback = 'node') {
  const ascii = transliterate(text == null ? '' : text)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const cut = ascii.slice(0, MAX_SLUG).replace(/-+$/g, '');
  if (cut) return cut;
  if (fallback === null) return '';
  return slugify(fallback, null) || 'node';
}

module.exports = { slugify, transliterate, MAX_SLUG };
