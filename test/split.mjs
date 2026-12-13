/**
 * Splitter unit test: long messages become multiple parts without losing
 * characters, breaking table rows, or leaving a fence unterminated.
 */
import assert from 'node:assert/strict'
import { splitMessage } from '../lib/adapters/split.js'

let checks = 0
const ok = (label, fn) => { fn(); checks += 1; console.log('  ✓', label) }

console.log('🧪 splitter')

// 1. A short message is untouched (no pointless splitting).
ok('short message is one part', () => {
  const parts = splitMessage('hello', { max: 2000 })
  assert.deepEqual(parts, ['hello'])
})

// 2. No character is lost.
ok('no content is lost', () => {
  const body = Array.from({ length: 300 }, (_, i) => `line ${i} 内容`).join('\n')
  const parts = splitMessage(body, { max: 500 })
  assert.ok(parts.length > 1, 'expected multiple parts')
  // Every line of the source appears in exactly one part.
  const flat = parts.join('\n').split('\n').filter(Boolean)
  const source = body.split('\n')
  assert.equal(flat.length, source.length, `line count ${flat.length} != ${source.length}`)
  for (const line of source) {
    assert.ok(parts.some((p) => p.split('\n').includes(line)), `line missing: ${line}`)
  }
})

// 3. Parts respect the soft cap (allow one line of slack).
ok('parts stay near the cap', () => {
  const body = Array.from({ length: 200 }, (_, i) => `row ${i}`).join('\n')
  const parts = splitMessage(body, { max: 300 })
  for (const part of parts) {
    assert.ok(part.length <= 300 + 20, `part too long: ${part.length}`)
  }
})

// 4. A table row is never cut in half.
ok('table rows stay whole', () => {
  const rows = Array.from({ length: 60 }, (_, i) => `| file${i}.ts | 说明文字 ${i} |`)
  const body = ['| 文件 | 说明 |', '|---|---|', ...rows].join('\n')
  const parts = splitMessage(body, { max: 400 })
  assert.ok(parts.length > 1, 'expected multiple parts')
  for (const part of parts) {
    for (const line of part.split('\n')) {
      if (line.trim() === '' || line.trim() === '```') continue
      assert.ok(line.startsWith('|'), `table row cut: ${JSON.stringify(line)}`)
      assert.ok(line.endsWith('|'), `table row cut: ${JSON.stringify(line)}`)
    }
  }
})

// 5. Continuation parts replay the table header so they still render.
ok('continuation replays table header', () => {
  const rows = Array.from({ length: 60 }, (_, i) => `| f${i} | x |`)
  const body = ['| 文件 | 说明 |', '|---|---|', ...rows].join('\n')
  const parts = splitMessage(body, { max: 300 })
  for (const part of parts.slice(1)) {
    const lines = part.split('\n')
    assert.equal(lines[0], '| 文件 | 说明 |', 'header not replayed')
    assert.equal(lines[1], '|---|---|', 'separator not replayed')
  }
})

// 6. An open code fence is closed and reopened.
ok('code fence closed and reopened', () => {
  const code = Array.from({ length: 80 }, (_, i) => `const v${i} = ${i}`)
  const body = ['```ts', ...code, '```', '', 'tail text'].join('\n')
  const parts = splitMessage(body, { max: 400 })
  assert.ok(parts.length > 1, 'expected multiple parts')
  for (const part of parts) {
    const fences = part.split('\n').filter((l) => l.trimStart().startsWith('```')).length
    assert.equal(fences % 2, 0, `unbalanced fence in part: ${JSON.stringify(part.slice(0, 80))}`)
  }
})

// 7. A single enormous line is hard-split, preferring sentence ends.
ok('giant single line is hard-split', () => {
  const sentence = '这是一个很长的句子，用来测试硬切分是否会在句子边界断开。'
  const body = sentence.repeat(30)
  const parts = splitMessage(body, { max: 200 })
  assert.ok(parts.length > 1, 'expected multiple parts')
  for (const part of parts) assert.ok(part.length <= 210, `part too long: ${part.length}`)
})

// 8. Balance: a slightly-over message splits into two even halves.
ok('slightly-over splits into two balanced halves', () => {
  const body = 'a'.repeat(1000) + '\n' + 'b'.repeat(1000) + '\n' + 'c'.repeat(200)
  const parts = splitMessage(body, { max: 1400 })
  assert.equal(parts.length, 2, `expected 2 parts, got ${parts.length}`)
  const ratio = Math.min(...parts.map((p) => p.length)) / Math.max(...parts.map((p) => p.length))
  assert.ok(ratio > 0.5, `parts unbalanced: ${parts.map((p) => p.length).join(' / ')}`)
})

// 9. The runaway guard fires and says so.
ok('runaway guard marks the tail', () => {
  const body = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n')
  const parts = splitMessage(body, { max: 100, maxParts: 3 })
  assert.equal(parts.length, 3)
  assert.ok(parts[2].includes('后续已截断'), 'missing truncation marker')
})

// 10. Decorator numbers parts.
ok('decorator numbers parts', () => {
  const body = Array.from({ length: 100 }, (_, i) => `l${i}`).join('\n')
  const parts = splitMessage(body, { max: 100, decorate: (p, i, n) => `(${i + 1}/${n})\n${p}` })
  assert.ok(parts[0].startsWith('(1/'), 'first part unnumbered')
  assert.ok(parts.at(-1).startsWith(`(${parts.length}/`), 'last part unnumbered')
})

// 11. Bad max is rejected loudly.
ok('invalid max throws', () => {
  assert.throws(() => splitMessage('x', { max: 0 }), /max must be a positive integer/)
})

console.log(`\n✅ splitter: ${checks} checks passed`)
