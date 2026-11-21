'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { slugify, transliterate } = require('../../lib/slug.js');
const { assignBases, isSafeFileName, resolveInside } = require('../../lib/naming.js');

test('FS-FMT-2 slug: Ukrainian transliteration, lowercase, digits, hyphen, max 48', () => {
  assert.equal(slugify('Лояльність бонуси'), 'loialnist-bonusy');
  assert.equal(slugify('Євген Їжак Юля Яна'), 'yevhen-yizhak-yulia-yana');
  assert.equal(slugify('Згорани'), 'zghorany');
  assert.equal(slugify('Calc  Bonus!!'), 'calc-bonus');
  assert.equal(slugify('Café déjà vu'), 'cafe-deja-vu');
  assert.equal(slugify('ещё объём'), 'eshchio-obiom');
  assert.match(slugify('x'.repeat(100)), /^x{48}$/);
  assert.equal(slugify('a'.repeat(47) + ' b'), 'a'.repeat(47));
  assert.equal(slugify('', 'function'), 'function');
  assert.equal(slugify('!!!', '???'), 'node');
  assert.equal(transliterate('щука'), 'shchuka');
});

test('FS-FMT-1 base names do not depend on order; id8 collisions escalate to id12 for both', () => {
  const items = [
    { id: 'aaaaaaaa11111111', label: 'One', fallback: 'tab' },
    { id: 'aaaaaaaa22222222', label: 'Two', fallback: 'tab' },
    { id: 'bbbbbbbbcccccccc', label: 'Three', fallback: 'tab' }
  ];
  const a = assignBases(items);
  const b = assignBases(items.slice().reverse());
  assert.deepEqual([...a.entries()].sort(), [...b.entries()].sort());
  assert.equal(a.get('aaaaaaaa11111111'), 'one--aaaaaaaa1111');
  assert.equal(a.get('aaaaaaaa22222222'), 'two--aaaaaaaa2222');
  assert.equal(a.get('bbbbbbbbcccccccc'), 'three--bbbbbbbb');
});

test('FS-FMT-1 renaming one item changes only its own name', () => {
  const items = [
    { id: '1111111111111111', label: 'Alpha', fallback: 'tab' },
    { id: '2222222222222222', label: 'Beta', fallback: 'tab' }
  ];
  const before = assignBases(items);
  const after = assignBases([{ ...items[0], label: 'Gamma' }, items[1]]);
  assert.equal(after.get('2222222222222222'), before.get('2222222222222222'));
  assert.notEqual(after.get('1111111111111111'), before.get('1111111111111111'));
});

test('FS-FMT-1 IDs with the same 12 characters use the full ID; odd IDs stay safe', () => {
  const bases = assignBases([
    { id: 'abcdefabcdef0001', label: 'x', fallback: 'n' },
    { id: 'abcdefabcdef0002', label: 'x', fallback: 'n' },
    { id: 'A.b/../c', label: 'x', fallback: 'n' },
    { id: 'a.b/../C', label: 'x', fallback: 'n' }
  ]);
  assert.equal(bases.get('abcdefabcdef0001'), 'x--abcdefabcdef0001');
  for (const base of bases.values()) assert.ok(isSafeFileName(`${base}.js`), base);
  assert.equal(new Set(bases.values()).size, 4);
});

test('FS-SEC-2 paths that leave src/ are rejected', () => {
  for (const bad of ['../x', '/etc/passwd', 'tabs/../../x', 'a\\b', 'tabs//x', '']) {
    assert.throws(() => resolveInside('/tmp/root', bad), { code: 'UNSAFE_PATH' });
  }
  assert.equal(resolveInside('/tmp/root', 'tabs/a.json'), '/tmp/root/tabs/a.json');
  assert.equal(isSafeFileName('../a.js'), false);
  assert.equal(isSafeFileName('calc--9f8e7d6c.initialize.js'), true);
});
