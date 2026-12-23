import assert from 'node:assert/strict'
import { test } from 'node:test'

import { changesIn, wordsOf } from './changelog.mjs'

test('a title loses its number and its prefix, and starts with a capital', () => {
    assert.equal(wordsOf('feat(hall): louder rain (#12)'), 'Louder rain')
    assert.equal(wordsOf('The Surge: hold on (#7)'), 'The Surge: hold on')
})

test('work a player never sees is left out', () => {
    const titles = ['chore: tidy (#1)', 'ci(shots): faster (#2)', 'docs: say more (#3)', 'Bump three to 0.188 (#4)', 'Initial commit']
    for (const title of titles) assert.equal(wordsOf(title), null, title)
})

test('the log is the merged pull requests and the named commits, newest first, in the words it was given', () => {
    const log = [
        'aaaaaaa1\x1f2026-12-20T10:00:00Z\x1ffix: old (#1)',
        'bbbbbbb1\x1f2026-12-23T01:00:00-05:00\x1fA title (#3)',
        'ccccccc1\x1f2026-12-22T10:00:00Z\x1fHalf done on a branch',
        'ddddddd1\x1f2026-12-21T10:00:00Z\x1fSecret (#2)',
        'eeeeeee1\x1f2026-12-19T10:00:00Z\x1fPhase 1',
        '',
    ].join('\n')
    assert.deepEqual(changesIn(log, { 2: null, 3: 'Better words', eeeeeee: 'The room opens' }), [
        { at: '2026-12-23T06:00:00.000Z', text: 'Better words' },
        { at: '2026-12-20T10:00:00.000Z', text: 'Old' },
        { at: '2026-12-19T10:00:00.000Z', text: 'The room opens' },
    ])
})
