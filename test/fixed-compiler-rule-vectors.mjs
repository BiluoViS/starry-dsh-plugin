// DSH's saved prompt preset rules are not the App asset regex profile.
// The first two cases are the frozen Rust tests/fixed_edition.rs fixture.
export const fixedRuleVectors = [
  { id: 'frozen-non-global', text: '港港 港', pattern: '(港+)', flags: 'imsu', replacement: '$1:$&:{{match}}:$$', expected: '港港:港港:港港:$ 港' },
  { id: 'frozen-global', text: '港港 港', pattern: '(港+)', flags: 'gimsu', replacement: '$1:$&:{{match}}:$$', expected: '港港:港港:港港:$ 港:港:港:$' },
  { id: 'mixed-tokens', text: 'cat cat', pattern: '(cat)', flags: 'g', replacement: '$0/$&/$01/$2/$9/$$/{{MaTcH}}', expected: '$0/cat/cat/$2/$9/$/cat $0/cat/cat/$2/$9/$/cat' },
  { id: 'numeric-and-named-pattern', text: 'cat dog', pattern: '(?<word>cat)|(dog)', flags: 'g', replacement: '$1:$2:$3', expected: 'cat::$3 :dog:$3' },
  { id: 'two-digit-fallback', text: 'abc', pattern: '(a)(b)(c)', flags: '', replacement: '$10/$2/$30', expected: 'a0/b/c0' },
  { id: 'literal-captured-token', text: '$1', pattern: '(\\$1)', flags: '', replacement: '$1/{{match}}/$$', expected: '$1/$1/$' },
  { id: 'literal-unknown-token', text: 'cat', pattern: 'cat', flags: '', replacement: '$x {{unknown}}', expected: '$x {{unknown}}' },
  { id: 'empty-unicode-matches', text: '🙂字', pattern: '(?=.)', flags: 'gu', replacement: '-', expected: '-🙂-字' },
  { id: 'empty-value-match', text: '', pattern: '^$', flags: '', replacement: 'empty', expected: 'empty' },
];

export const rejectedFixedRules = [
  { id: 'named-replacement', pattern: '(?<word>cat)', flags: '', replacement: '$<word>' },
  { id: 'context-prefix', pattern: 'cat', flags: '', replacement: '$`' },
  { id: 'context-suffix', pattern: 'cat', flags: '', replacement: "$'" },
  { id: 'duplicate-flag', pattern: 'cat', flags: 'gg', replacement: 'dog' },
  { id: 'empty-pattern', pattern: '', flags: '', replacement: 'dog' },
];
