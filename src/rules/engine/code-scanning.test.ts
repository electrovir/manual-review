import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    findLeadingCommentStart,
    findRegexEnd,
    getBracketDelta,
    isRegexStart,
} from './code-scanning.js';

describe(isRegexStart.name, () => {
    it('tells a regex literal from division', () => {
        assert.deepEquals(
            [
                isRegexStart('x = /a/', 4),
                isRegexStart('return /a/', 7),
                isRegexStart('a / b', 2),
            ],
            [
                true,
                true,
                false,
            ],
        );
    });
});

describe(findRegexEnd.name, () => {
    it('skips escapes and character classes', () => {
        const code = String.raw`/a\/[/]b/g`;
        assert.strictEquals(findRegexEnd(code, 0), 8);
    });

    it('returns the code length when the regex never closes', () => {
        assert.strictEquals(findRegexEnd('/ab', 0), 3);
    });
});

describe(getBracketDelta.name, () => {
    it('ignores brackets in strings, regexes, and comments', () => {
        assert.deepEquals(
            [
                getBracketDelta("const a = { b: ['(', /[(]/, `{`], // ("),
                getBracketDelta('}) ]'),
                getBracketDelta(String.raw`['\'(', {`),
            ],
            [
                1,
                -3,
                2,
            ],
        );
    });
});

describe(findLeadingCommentStart.name, () => {
    const lines = [
        'const a = 1;\n',
        '/**\n',
        ' * Doc.\n',
        ' */\n',
        '// note\n',
        'function b() {}\n',
    ];

    it('includes the whole comment block', () => {
        assert.strictEquals(findLeadingCommentStart(lines, 5), 1);
    });

    it('returns the line itself when no comment precedes it', () => {
        assert.strictEquals(findLeadingCommentStart(lines, 1), 1);
    });

    it('reaches the first line when only comments precede', () => {
        assert.strictEquals(
            findLeadingCommentStart(
                [
                    '// a\n',
                    'b\n',
                ],
                1,
            ),
            0,
        );
    });
});
