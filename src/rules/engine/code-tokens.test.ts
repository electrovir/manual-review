import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    blankComments,
    dropTrailingCommas,
    findClosingBracket,
    findFreeName,
    flattenCode,
    indexOfTokenRun,
    isIdentifier,
    splitTopLevel,
    squashCode,
    stripComments,
    tokenizeCode,
    tokenizeLine,
} from './code-tokens.js';

describe(tokenizeLine.name, () => {
    it('keeps a string literal as one token', () => {
        assert.deepEquals(tokenizeLine("const a = 'x y' + 12;"), [
            'const',
            'a',
            '=',
            "'x y'",
            '+',
            '12',
            ';',
        ]);
    });
});

describe(tokenizeCode.name, () => {
    it('joins spread and arrow operators', () => {
        assert.deepEquals(tokenizeCode('(...args) => 1.5'), [
            '(',
            '...',
            'args',
            ')',
            '=>',
            '1.5',
        ]);
    });
});

describe(stripComments.name, () => {
    it('removes comments but keeps a URL inside a string', () => {
        assert.strictEquals(
            stripComments("a /* b */ c // d\nconst u = 'http://x'; // e"),
            "a  c \nconst u = 'http://x'; ",
        );
    });

    it('keeps comment markers inside strings and templates', () => {
        assert.strictEquals(
            stripComments("const include = ['src/*.ts'];\nuse(helper);\n/** docs */\nx(`a // b`);"),
            "const include = ['src/*.ts'];\nuse(helper);\n\nx(`a // b`);",
        );
    });
});

describe(blankComments.name, () => {
    it('turns a multi-line comment into spaces that keep its line breaks', () => {
        assert.strictEquals(
            blankComments("/**\n * a\n */\nconst u = 'http://x'; // e"),
            "   \n    \n   \nconst u = 'http://x';     ",
        );
    });
});

describe(flattenCode.name, () => {
    it('drops whitespace and comments', () => {
        assert.strictEquals(flattenCode('a +\n b // c'), 'a+b');
    });
});

describe(squashCode.name, () => {
    it('reads reformatted code as equal', () => {
        assert.strictEquals(squashCode('f(a,\n  b)'), squashCode('f( a, b )'));
    });
});

describe(findClosingBracket.name, () => {
    const tokens = tokenizeCode('f(a, [b]) {');

    it('finds the matching bracket past nested ones', () => {
        assert.strictEquals(findClosingBracket(tokens, 1), 7);
    });

    it('does not read inherited object keys as brackets', () => {
        assert.strictEquals(
            findClosingBracket(
                [
                    '(',
                    'toString',
                    ')',
                ],
                0,
            ),
            2,
        );
    });

    it('skips empty tokens', () => {
        assert.strictEquals(
            findClosingBracket(
                [
                    '(',
                    '',
                    ')',
                ],
                0,
            ),
            2,
        );
    });

    it('returns undefined when the bracket never closes', () => {
        assert.isUndefined(findClosingBracket(tokens, tokens.length - 1));
    });
});

describe(isIdentifier.name, () => {
    it('accepts a name and rejects a number, a string, a path, or nothing', () => {
        assert.deepEquals(
            [
                'name',
                '$_a1',
                '1a',
                "'a'",
                'a.b',
                undefined,
            ].map((token) => isIdentifier(token)),
            [
                true,
                true,
                false,
                false,
                false,
                false,
            ],
        );
    });
});

describe(findFreeName.name, () => {
    it('appends the lowest number from 2 that is not taken', () => {
        assert.strictEquals(
            findFreeName({
                name: 'value',
                isTaken(candidate) {
                    return candidate === 'value2' || candidate === 'value3';
                },
            }),
            'value4',
        );
    });
});

describe(splitTopLevel.name, () => {
    it('ignores separators inside brackets and drops empty parts', () => {
        assert.deepEquals(splitTopLevel(tokenizeCode('a, f(b, c), , [d, e]'), ','), [
            ['a'],
            [
                'f',
                '(',
                'b',
                ',',
                'c',
                ')',
            ],
            [
                '[',
                'd',
                ',',
                'e',
                ']',
            ],
        ]);
    });
});

describe(dropTrailingCommas.name, () => {
    it('drops only commas before a closing bracket', () => {
        assert.deepEquals(dropTrailingCommas(tokenizeCode('f(a, b,)')), [
            'f',
            '(',
            'a',
            ',',
            'b',
            ')',
        ]);
    });
});

describe(indexOfTokenRun.name, () => {
    it('finds a contiguous run and reports a miss as -1', () => {
        const haystack = [
            'a',
            'b',
            'c',
            'd',
        ];
        assert.deepEquals(
            [
                indexOfTokenRun({
                    haystack,
                    needle: [
                        'c',
                        'd',
                    ],
                }),
                indexOfTokenRun({
                    haystack,
                    needle: [
                        'b',
                        'd',
                    ],
                }),
            ],
            [
                2,
                -1,
            ],
        );
    });

    it('finds nothing for an empty needle', () => {
        assert.strictEquals(
            indexOfTokenRun({
                haystack: [
                    'a',
                ],
                needle: [],
            }),
            -1,
        );
    });
});
