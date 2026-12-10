// 러시아어 맞춤법 사전(Hunspell ru_RU, dictionary-ru 패키지, BSD-3-Clause)의 모든 소문자 낱말 꼴을
// 블룸 필터(src/main/lexicon/ru-words.bloom)로 만든다. 사전을 바꿀 때만 다시 돌리면 된다:
//   npm i --no-save nspell@2.1.5 dictionary-ru@3.0.0 && node scripts/build-lexicon.mjs
import { build } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const nspell = require('nspell');
const dictDir = new URL('../node_modules/dictionary-ru/', import.meta.url);

// 앱과 똑같은 해시를 쓰도록 src/shared/garble.ts 를 그대로 불러온다
const bundled = await build({ entryPoints: ['src/shared/garble.ts'], bundle: true, format: 'esm', write: false, logLevel: 'error' });
const { WordFilter, normalizeRussian } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));

const spell = nspell({ aff: await readFile(new URL('index.aff', dictDir)), dic: await readFile(new URL('index.dic', dictDir)) });
const words = new Set();
for (const w of Object.keys(spell.data)) {
  if (w !== w.toLowerCase() || !/^[а-яё]+$/.test(w)) continue; // 이름·약어(대문자)는 앱도 보지 않는다
  words.add(normalizeRussian(w));
}
const BITS_PER_WORD = 12; // 잘못 '있다'고 할 확률 약 0.3%
const bytes = WordFilter.build(words, words.size, BITS_PER_WORD);
await mkdir('src/main/lexicon', { recursive: true });
await writeFile('src/main/lexicon/ru-words.bloom', bytes);
const license = await readFile(new URL('license', dictDir), 'utf8');
await writeFile(
  'src/main/lexicon/LICENSE-ru-dictionary.txt',
  'ru-words.bloom 은 아래 러시아어 맞춤법 사전(Hunspell ru_RU, npm dictionary-ru 3.0.0)에서 만든 변형본입니다.\n' +
    'Modified version: all lower-case word forms of the dictionary, expanded with its affix rules and stored as a Bloom filter (ё written as е).\n\n' +
    license,
);
console.log(`낱말 ${words.size}개 → ${bytes.length} 바이트`);
