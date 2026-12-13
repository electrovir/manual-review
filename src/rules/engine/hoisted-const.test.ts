import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    buildHoistedConstLines,
    buildReplacementLine,
    findAddedConstSpans,
    findUseSite,
    isEvaluationSensitive,
    isHoistedPastDeclaration,
    isNameDeclared,
    type UseSite,
} from './hoisted-const.js';

const exactSimilarity: Parameters<typeof findUseSite>[0]['scoreSimilarity'] = (left, right) => {
    return left === right ? 1 : 0.5;
};

describe(findAddedConstSpans.name, () => {
    const lines = [
        'function f() {\n',
        '    const a = {\n',
        '        b: 1,\n',
        '    };\n',
        '    const c = 2;\n',
        '    return a;\n',
        '}\n',
    ];

    it('finds multi-line and single-line consts inside added lines', () => {
        assert.deepEquals(
            findAddedConstSpans(
                lines,
                new Set([
                    1,
                    2,
                    3,
                    4,
                ]),
            ),
            [
                {
                    name: 'a',
                    initializer: '{\n        b: 1,\n    }',
                    start: 1,
                    end: 4,
                },
                {
                    name: 'c',
                    initializer: '2',
                    start: 4,
                    end: 5,
                },
            ],
        );
    });

    it('skips a const that extends past the added lines', () => {
        assert.deepEquals(
            findAddedConstSpans(
                lines,
                new Set([
                    1,
                    2,
                ]),
            ),
            [],
        );
    });
});

describe(findUseSite.name, () => {
    it('reads a property value and keeps its key and trailing comma', () => {
        assert.deepEquals(
            findUseSite({
                removedText: '    tasks: [a, b],\n',
                initializer: '[a, b]',
                scoreSimilarity: exactSimilarity,
            }),
            {
                prefix: 'tasks:',
                suffix: ',',
                interpolated: false,
                ratio: 1,
            },
        );
    });

    it('reads a template interpolation', () => {
        assert.deepEquals(
            findUseSite({
                removedText: '${a + b}\n',
                initializer: 'a + b',
                scoreSimilarity: exactSimilarity,
            }),
            {
                prefix: '',
                suffix: '',
                interpolated: true,
                ratio: 1,
            },
        );
    });

    it('rejects a key with nothing after it', () => {
        assert.isUndefined(
            findUseSite({
                removedText: 'tasks:',
                initializer: '[a, b]',
                scoreSimilarity: exactSimilarity,
            }),
        );
    });

    it('rejects array elements that only resemble the array holding them', () => {
        assert.isUndefined(
            findUseSite({
                removedText: '        first,\n        second,\n',
                initializer: '[\n        first,\n        second,\n    ]',
                scoreSimilarity() {
                    return 0.95;
                },
            }),
        );
    });

    it('scores an edited expression, and rejects half of one', () => {
        assert.deepEquals(
            [
                findUseSite({
                    removedText: 'f(a, c)',
                    initializer: 'f(a, b)',
                    scoreSimilarity: exactSimilarity,
                })?.ratio,
                findUseSite({
                    removedText: 'f(a,',
                    initializer: 'f(a, b)',
                    scoreSimilarity: exactSimilarity,
                }),
            ],
            [
                0.5,
                undefined,
            ],
        );
    });
});

describe(buildReplacementLine.name, () => {
    const site: UseSite = {
        prefix: 'tasks:',
        suffix: ',',
        interpolated: false,
        ratio: 1,
    };

    it('collapses a key matching the const name to shorthand', () => {
        assert.strictEquals(
            buildReplacementLine({
                site,
                name: 'tasks',
                indent: '    ',
            }),
            '    tasks,\n',
        );
    });

    it('keeps the key when the const is named differently, and handles interpolation', () => {
        assert.deepEquals(
            [
                buildReplacementLine({
                    site,
                    name: 'list',
                    indent: '    ',
                }),
                buildReplacementLine({
                    site: {
                        ...site,
                        prefix: '',
                        interpolated: true,
                    },
                    name: 'list',
                    indent: '',
                }),
            ],
            [
                '    tasks: list,\n',
                '${list}\n',
            ],
        );
    });
});

describe('buildReplacementLine without a key', () => {
    it('puts the name where the bare expression stood', () => {
        assert.strictEquals(
            buildReplacementLine({
                site: {
                    prefix: '',
                    suffix: ';',
                    interpolated: false,
                    ratio: 1,
                },
                name: 'list',
                indent: '    ',
            }),
            '    list;\n',
        );
    });
});

describe(isNameDeclared.name, () => {
    it('matches a declaration but not a mention', () => {
        assert.deepEquals(
            [
                isNameDeclared(['    const $x = 1;'], '$x'),
                isNameDeclared(['    use($x);'], '$x'),
            ],
            [
                true,
                false,
            ],
        );
    });
});

describe(isHoistedPastDeclaration.name, () => {
    const lines = [
        'const a = 1;\n',
        'const b = a;\n',
        'run(b);\n',
    ];

    it('flags an initializer that reads a declaration it would jump over', () => {
        assert.isTrue(
            isHoistedPastDeclaration({
                lines,
                from: 1,
                to: 3,
                initializer: 'b + 1',
            }),
        );
    });

    it('allows an initializer that reads nothing declared in the range', () => {
        assert.isFalse(
            isHoistedPastDeclaration({
                lines,
                from: 1,
                to: 3,
                initializer: 'a + 1',
            }),
        );
    });
});

describe(isEvaluationSensitive.name, () => {
    it('flags writes and waits but not comparisons or arrows', () => {
        assert.deepEquals(
            [
                isEvaluationSensitive('await load()'),
                isEvaluationSensitive('count++'),
                isEvaluationSensitive('(x = 1)'),
                isEvaluationSensitive('a === b ? () => 1 : a >= 2'),
                isEvaluationSensitive('(box.n += 1)'),
                isEvaluationSensitive('flag ||= other'),
                isEvaluationSensitive('bits >>= 1'),
                isEvaluationSensitive('a <= b && c != d'),
            ],
            [
                true,
                true,
                true,
                false,
                true,
                true,
                true,
                false,
            ],
        );
    });
});

describe(buildHoistedConstLines.name, () => {
    it('indents the continuation lines of a bare expression that moves deeper', () => {
        assert.deepEquals(
            buildHoistedConstLines({
                oldLines: [
                    'f(\n',
                    '  a,\n',
                    ');\n',
                ],
                site: {
                    prefix: '',
                    suffix: ';',
                    interpolated: false,
                    ratio: 1,
                },
                name: 'result',
                indent: '    ',
            }),
            [
                '    const result = f(\n',
                '      a,\n',
                '    );\n',
            ],
        );
    });

    it('rewrites a property as a const at the new indent and keeps the old shape', () => {
        assert.deepEquals(
            buildHoistedConstLines({
                oldLines: [
                    '        tasks: [\n',
                    '            a,\n',
                    '        ],\n',
                ],
                site: {
                    prefix: 'tasks:',
                    suffix: ',',
                    interpolated: false,
                    ratio: 1,
                },
                name: 'tasks',
                indent: '    ',
            }),
            [
                '    const tasks = [\n',
                '        a,\n',
                '    ];\n',
            ],
        );
    });
});
