/* SPDX-License-Identifier: AGPL-3.0-only */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const editorDir = fileURLToPath(new URL('.', import.meta.url))
const agentDir = path.resolve(editorDir, '../../../services/agent')

const { outputFiles } = await build({
    stdin: {
        contents: `
            export * from './inlineEditUtils';
            export { stripAnsi, recordTerminalSnapshot, clearTerminalSnapshot, getRecentTerminalSnapshot, formatRulesBlock } from '${agentDir.replace(/\\/g, '/')}/projectRules';
        `,
        resolveDir: editorDir,
        loader: 'ts'
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm'
})

const mod = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`)

test('inlineEditUtils: stripCodeFences unwraps fenced code while preserving indentation', () => {
    const fenced = '```ts\n    const x = 1;\n    return x;\n```'
    assert.equal(mod.stripCodeFences(fenced), '    const x = 1;\n    return x;')
    assert.equal(mod.stripCodeFences('plain()\n'), 'plain()')
    assert.equal(mod.stripCodeFences('```js\n```'), '')
})

test('inlineEditUtils: computeInlineDiff produces accurate add/remove/same hunks', () => {
    const diff = mod.computeInlineDiff('const a = 1\nconst b = 2\nconst c = 3', 'const a = 1\nconst b = 20\nconst c = 3\nconst d = 4')
    assert.deepEqual(diff, [
        { kind: 'same', text: 'const a = 1' },
        { kind: 'remove', text: 'const b = 2' },
        { kind: 'add', text: 'const b = 20' },
        { kind: 'same', text: 'const c = 3' },
        { kind: 'add', text: 'const d = 4' }
    ])
})

test('inlineEditUtils: buildInlineEditMessages frames insert vs replace cleanly', () => {
    const replaceMsgs = mod.buildInlineEditMessages({
        filePath: 'src/app.ts',
        language: 'typescript',
        instruction: 'Use const',
        selectedText: 'let x = 1',
        beforeContext: '// top',
        afterContext: '// bottom',
        isInsert: false
    })
    assert.equal(replaceMsgs.length, 2)
    assert.match(replaceMsgs[1].content, /<selected_code>\nlet x = 1\n<\/selected_code>/)

    const insertMsgs = mod.buildInlineEditMessages({
        filePath: 'src/app.ts',
        language: 'typescript',
        instruction: 'Add logger',
        selectedText: '',
        beforeContext: '',
        afterContext: '',
        isInsert: true
    })
    assert.match(insertMsgs[1].content, /<cursor_insertion_point \/>/)
})

test('projectRules: stripAnsi and terminal ring buffer bound output safely', () => {
    mod.clearTerminalSnapshot('tab-1')
    mod.recordTerminalSnapshot('tab-1', '\x1b[32mPASS\x1b[0m tests ok\r\n')
    assert.equal(mod.getRecentTerminalSnapshot(), 'PASS tests ok')

    const big = 'x'.repeat(10_000)
    mod.recordTerminalSnapshot('tab-1', big)
    assert.equal(mod.getRecentTerminalSnapshot().length, 6000)
    mod.clearTerminalSnapshot('tab-1')
})

test('projectRules: formatRulesBlock skips empty entries and enforces total budget', () => {
    const res = mod.formatRulesBlock([
        { source: 'KALYNT.md', content: '  Use strict TS.  ' },
        { source: '.kalynt/rules/empty.md', content: '   ' },
        { source: '.kalynt/skills/deploy/SKILL.md', content: 'Run tests before deploy.' }
    ])
    assert.equal(res.count, 2)
    assert.deepEqual(res.sources, ['KALYNT.md', '.kalynt/skills/deploy/SKILL.md'])
    assert.match(res.promptBlock, /## KALYNT\.md\nUse strict TS\./)
    assert.match(res.promptBlock, /## \.kalynt\/skills\/deploy\/SKILL\.md\nRun tests before deploy\./)
})
