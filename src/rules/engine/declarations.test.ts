// cspell:words consta

import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {splitLines} from '../../git/file-state.js';
import {
    getLineIndexes,
    isWordMentioned,
    parseDeclarations,
    toComparableDeclaration,
} from './declarations.js';

describe(parseDeclarations.name, () => {
    it('finds top-level declarations with their leading comment and skips nested ones', () => {
        const lines = splitLines(
            [
                'import {a} from "a";',
                '',
                '/** Doc. */',
                'export function first(',
                '    a: string,',
                '): string {',
                '    const nested = 1;',
                '    return a;',
                '}',
                '',
                'export const second = {',
                '    key: 1,',
                '};',
                'type Third = A',
                '    | B;',
                '',
            ].join('\n'),
        );
        assert.deepEquals(
            parseDeclarations(lines).map(({name, start, end}) => {
                return {
                    name,
                    start,
                    end,
                };
            }),
            [
                {
                    name: 'first',
                    start: 2,
                    end: 9,
                },
                {
                    name: 'second',
                    start: 10,
                    end: 13,
                },
                {
                    name: 'Third',
                    start: 13,
                    end: 15,
                },
            ],
        );
    });

    it('treats a wrapped signature and its trailing comma as the same declaration', () => {
        const [wrapped] = parseDeclarations(
            splitLines('export function f(\n    a: string,\n) {}\n'),
        );
        const [single] = parseDeclarations(splitLines('function f(a: string) {}\n'));
        assert.strictEquals(wrapped?.normalized, single?.normalized);
    });
});

describe(toComparableDeclaration.name, () => {
    it('drops export, whitespace, and trailing commas', () => {
        assert.strictEquals(
            toComparableDeclaration([
                'export const a = [\n',
                '    1,\n',
                '];\n',
            ]),
            'consta=[1];',
        );
    });
});

describe('unterminated declarations', () => {
    it('run to the end of the file', () => {
        assert.deepEquals(
            parseDeclarations(splitLines('const a = {\n    b: 1,\n')).map(({end}) => end),
            [
                2,
            ],
        );
    });
});

describe(getLineIndexes.name, () => {
    it('lists the indexes of a range', () => {
        assert.deepEquals(
            getLineIndexes({
                start: 2,
                end: 5,
            }),
            [
                2,
                3,
                4,
            ],
        );
    });
});

describe(isWordMentioned.name, () => {
    it('matches whole identifiers only', () => {
        assert.deepEquals(
            [
                isWordMentioned(['const x = $a + 1;'], '$a'),
                isWordMentioned(['const x = $ab + 1;'], '$a'),
                isWordMentioned(['const x = b_a;'], 'a'),
            ],
            [
                true,
                false,
                false,
            ],
        );
    });
});
