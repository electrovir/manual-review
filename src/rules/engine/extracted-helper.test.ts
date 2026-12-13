import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {tokenizeCode} from './code-tokens.js';
import {
    countNameReads,
    findBodyReplacementArguments,
    findCallbackSpan,
    findFunctionBodyLineRange,
    HelperParamStyle,
    inlineReferences,
    parseCall,
    parseConstInitializer,
    parseHelper,
    parseLocalConst,
    parseParams,
    parseRemovedLocalConst,
    parseRemovedLocalFunction,
    replaceArgumentsWithParams,
    substituteArguments,
    toReturnLine,
} from './extracted-helper.js';

const positionalHelper = parseHelper(
    'export function add(left: number, right: number) {\n    return left + right;\n}',
);
const objectHelper = parseHelper(
    'function pick({id, name}: Params) {\n    return {id, label: name};\n}',
);

describe(parseHelper.name, () => {
    it('parses a positional helper', () => {
        assert.deepEquals(positionalHelper, {
            name: 'add',
            style: HelperParamStyle.Positional,
            params: [
                'left',
                'right',
            ],
            body: 'return left + right ;',
        });
    });

    it('parses an object helper with type parameters and modifiers', () => {
        assert.deepEquals(
            parseHelper('export async function load<T>({id}: {id: string}) {\n    return id;\n}'),
            {
                name: 'load',
                style: HelperParamStyle.Object,
                params: ['id'],
                body: 'return id ;',
            },
        );
    });

    it('rejects defaults, arrow functions, and unclosed bodies', () => {
        assert.deepEquals(
            [
                parseHelper('function f(a = 1) {}'),
                parseHelper('const f = () => {};'),
                parseHelper('function f(a) { return 1; } extra'),
            ],
            [
                undefined,
                undefined,
                undefined,
            ],
        );
    });
});

describe('parseHelper with a malformed signature', () => {
    it('rejects a missing name, unclosed type parameters, no parameter list, and unclosed parameters', () => {
        assert.isTrue(
            [
                'function',
                'function () {}',
                'function f<T() {}',
                'function f {}',
                'function f(a, b {}',
            ].every((declarationText) => parseHelper(declarationText) == undefined),
        );
    });
});

describe(parseParams.name, () => {
    it('accepts an optional annotated name and rejects a rest parameter', () => {
        assert.deepEquals(
            [
                parseParams(tokenizeCode('a?: string, b')),
                parseParams(tokenizeCode('...rest')),
                parseParams(tokenizeCode('{a, b = 1}')),
                parseParams(tokenizeCode('{a')),
            ],
            [
                {
                    style: HelperParamStyle.Positional,
                    params: [
                        'a',
                        'b',
                    ],
                },
                undefined,
                undefined,
                undefined,
            ],
        );
    });
});

describe(parseCall.name, () => {
    it('maps positional arguments to parameters', () => {
        assert.deepEquals(
            parseCall({
                callText: 'add(1, f(2, 3));',
                helper: assertHelper(positionalHelper),
            }),
            new Map([
                [
                    'left',
                    '1',
                ],
                [
                    'right',
                    'f ( 2 , 3 )',
                ],
            ]),
        );
    });

    it('maps object arguments, including shorthand, and rejects omitted keys by default', () => {
        const helper = assertHelper(objectHelper);
        assert.deepEquals(
            [
                parseCall({
                    callText: 'pick({id, name: user.name})',
                    helper,
                }),
                parseCall({
                    callText: 'pick({id})',
                    helper,
                }),
                parseCall({
                    callText: 'pick({id})',
                    helper,
                    allowOmittedParams: true,
                }),
            ],
            [
                new Map([
                    [
                        'id',
                        'id',
                    ],
                    [
                        'name',
                        'user . name',
                    ],
                ]),
                undefined,
                new Map([
                    [
                        'id',
                        'id',
                    ],
                ]),
            ],
        );
    });

    it('rejects calls that do not match the helper', () => {
        const positional = assertHelper(positionalHelper);
        const object = assertHelper(objectHelper);
        assert.isTrue(
            [
                {
                    callText: 'sub(1, 2)',
                    helper: positional,
                },
                {
                    callText: 'add(1, 2',
                    helper: positional,
                },
                {
                    callText: 'add(1)',
                    helper: positional,
                },
                {
                    callText: 'pick(user)',
                    helper: object,
                },
                {
                    callText: 'pick({id, name} extra)',
                    helper: object,
                },
                {
                    callText: 'pick({id, ...rest})',
                    helper: object,
                },
                {
                    callText: 'pick({id, name.x})',
                    helper: object,
                },
                {
                    callText: 'pick({id, other: 1})',
                    helper: object,
                    allowOmittedParams: true,
                },
            ].every((params) => parseCall(params) == undefined),
        );
    });

    it('rejects a call that is not the whole statement', () => {
        assert.isUndefined(
            parseCall({
                callText: 'add(1, 2) + 3',
                helper: assertHelper(positionalHelper),
            }),
        );
    });
});

function assertHelper<T>(value: T | undefined): T {
    assert.isDefined(value);
    return value;
}

describe(substituteArguments.name, () => {
    it('expands shorthand and leaves keys alone', () => {
        assert.strictEquals(
            substituteArguments(
                assertHelper(objectHelper),
                new Map([
                    [
                        'id',
                        'user.id',
                    ],
                    [
                        'name',
                        'n',
                    ],
                ]),
            ),
            'return { id: user.id , label : n } ;',
        );
    });

    it('expands a shorthand property', () => {
        assert.strictEquals(
            substituteArguments(
                {
                    body: 'return { id } ;',
                },
                new Map([
                    [
                        'id',
                        'x',
                    ],
                ]),
            ),
            'return { id: x } ;',
        );
    });
});

describe('substituteArguments around nesting', () => {
    it('leaves member accesses and keys alone and expands a shorthand after a nested group', () => {
        assert.deepEquals(
            [
                substituteArguments(
                    {
                        body: 'return o . id + { id : 1 , k : f ( 1 ) , id } ;',
                    },
                    new Map([
                        [
                            'id',
                            'x',
                        ],
                    ]),
                ),
                substituteArguments(
                    {
                        body: 'a , id , b',
                    },
                    new Map([
                        [
                            'id',
                            'x',
                        ],
                    ]),
                ),
            ],
            [
                'return o . id + { id : 1 , k : f ( 1 ) , id: x } ;',
                'a , x , b',
            ],
        );
    });
});

describe(parseConstInitializer.name, () => {
    it('returns the initializer tokens past a type annotation', () => {
        assert.deepEquals(
            parseConstInitializer({
                declarationText: 'export const a: Map<string, number> = new Map();',
                name: 'a',
            }),
            [
                'new',
                'Map',
                '(',
                ')',
            ],
        );
    });

    it('returns undefined without an initializer and tolerates a missing semicolon', () => {
        assert.deepEquals(
            [
                parseConstInitializer({
                    declarationText: 'const a;',
                    name: 'a',
                }),
                parseConstInitializer({
                    declarationText: 'const a = ;',
                    name: 'a',
                }),
                parseConstInitializer({
                    declarationText: 'const a = 1',
                    name: 'a',
                }),
            ],
            [
                undefined,
                undefined,
                [
                    '1',
                ],
            ],
        );
    });

    it('returns undefined for another name', () => {
        assert.isUndefined(
            parseConstInitializer({
                declarationText: 'const a = 1;',
                name: 'b',
            }),
        );
    });
});

describe(inlineReferences.name, () => {
    it('replaces reads only and reports no reads as undefined', () => {
        assert.deepEquals(
            [
                inlineReferences({
                    text: 'f(x, o.x, {x: 1})',
                    name: 'x',
                    replacement: [
                        '(',
                        '1',
                        ')',
                    ],
                }),
                inlineReferences({
                    text: 'f(y)',
                    name: 'x',
                    replacement: ['1'],
                }),
            ],
            [
                'f((1),o.x,{x:1})',
                undefined,
            ],
        );
    });
});

describe(countNameReads.name, () => {
    it('does not count property accesses or keys', () => {
        assert.strictEquals(
            countNameReads({
                text: 'x + o.x + {x: x}',
                name: 'x',
            }),
            2,
        );
    });
});

describe(parseRemovedLocalFunction.name, () => {
    it('parses a zero-parameter function and ignores surrounding blank lines', () => {
        assert.deepEquals(
            parseRemovedLocalFunction([
                '\n',
                '    function run() {\n',
                '        go();\n',
                '    }\n',
                '\n',
            ]),
            {
                name: 'run',
                bodyLines: ['        go();\n'],
            },
        );
    });

    it('rejects a hunk of only blank lines', () => {
        assert.isUndefined(parseRemovedLocalFunction(['\n']));
    });

    it('rejects a function that takes parameters', () => {
        assert.isUndefined(
            parseRemovedLocalFunction([
                'function run(a) {\n',
                'go();\n',
                '}\n',
            ]),
        );
    });
});

describe(parseRemovedLocalConst.name, () => {
    it('parses one indented const statement', () => {
        assert.deepEquals(parseRemovedLocalConst(['    const a = f(1);\n']), {
            name: 'a',
            lines: ['    const a = f(1);\n'],
        });
    });

    it('rejects a hunk of only blank lines', () => {
        assert.isUndefined(parseRemovedLocalConst(['\n']));
    });

    it('rejects a hunk with a second statement', () => {
        assert.isUndefined(
            parseRemovedLocalConst([
                '    const a = 1;\n',
                '    run();\n',
            ]),
        );
    });
});

describe('toReturnLine rejections', () => {
    it('rewrites an unindented const and rejects other lines', () => {
        assert.deepEquals(
            [
                toReturnLine({
                    line: 'const a = 1;',
                    name: 'a',
                }),
                toReturnLine({
                    line: 'const b = 1;',
                    name: 'a',
                }),
                toReturnLine({
                    line: 'const a;',
                    name: 'a',
                }),
            ],
            [
                'return 1;',
                undefined,
                undefined,
            ],
        );
    });
});

describe(toReturnLine.name, () => {
    it('rewrites a typed const as a return', () => {
        assert.strictEquals(
            toReturnLine({
                line: '    const a: Map<string, number> = new Map();',
                name: 'a',
            }),
            '    return new Map();',
        );
    });
});

describe(findFunctionBodyLineRange.name, () => {
    it('finds the body braces after a multi-line parameter list', () => {
        assert.deepEquals(
            findFunctionBodyLineRange([
                'function f(\n',
                '    a: {b: number},\n',
                ') {\n',
                '    run();\n',
                '}\n',
            ]),
            {
                open: 2,
                close: 4,
            },
        );
    });
});

describe(findFunctionBodyLineRange.name + ' rejections', () => {
    it('rejects a function with no closing line', () => {
        assert.isUndefined(
            findFunctionBodyLineRange([
                'function f() {\n',
                '    run(); }\n',
            ]),
        );
    });
});

describe(findCallbackSpan.name, () => {
    it('finds the call and its arrow wrapper', () => {
        const tokens = tokenizeCode('use(() => { go(1); });');
        assert.deepEquals(findCallbackSpan(tokens, 'go'), {
            start: 2,
            end: 11,
            callStart: 6,
            callEnd: 9,
        });
    });

    it('finds an unwrapped arrow body and a block without a semicolon', () => {
        assert.deepEquals(
            [
                findCallbackSpan(tokenizeCode('use(() => go(1))'), 'go'),
                findCallbackSpan(tokenizeCode('use(() => { go(1) })'), 'go'),
            ],
            [
                {
                    start: 2,
                    end: 8,
                    callStart: 5,
                    callEnd: 8,
                },
                {
                    start: 2,
                    end: 10,
                    callStart: 6,
                    callEnd: 9,
                },
            ],
        );
    });

    it('rejects an unclosed call and a block with more after the call', () => {
        assert.deepEquals(
            [
                findCallbackSpan(tokenizeCode('go(1'), 'go'),
                findCallbackSpan(tokenizeCode('use(() => { go(1); other(); })'), 'go'),
                findCallbackSpan(tokenizeCode('use(() => { go(1) other() })'), 'go'),
            ],
            [
                undefined,
                undefined,
                undefined,
            ],
        );
    });

    it('returns undefined for a property call', () => {
        assert.isUndefined(findCallbackSpan(tokenizeCode('o.go(1)'), 'go'));
    });
});

describe(replaceArgumentsWithParams.name, () => {
    it('replaces whole-token arguments with their parameter names', () => {
        assert.strictEquals(
            replaceArgumentsWithParams(
                'a.b + a.bc',
                new Map([
                    [
                        'x',
                        'a.b',
                    ],
                ]),
            ),
            'x + a.bc',
        );
    });
});

describe(parseLocalConst.name, () => {
    it('returns the name and initializer', () => {
        assert.deepEquals(
            parseLocalConst([
                'const a = {\n',
                '    b: 1,\n',
                '};\n',
            ]),
            {
                name: 'a',
                initializer: '{\n    b: 1,\n}',
            },
        );
    });

    it('rejects a parenthesized arrow function', () => {
        assert.isUndefined(parseLocalConst(['const a = (x) => x;\n']));
    });

    it('handles a long whitespace run inside the initializer', () => {
        assert.deepEquals(parseLocalConst([`const a = 1${' '.repeat(100_000)}x;\n`]), {
            name: 'a',
            initializer: `1${' '.repeat(100_000)}x`,
        });
    });
});

describe(findBodyReplacementArguments.name, () => {
    const helper = assertHelper(positionalHelper);

    it('matches a body swapped for a call', () => {
        assert.deepEquals(
            findBodyReplacementArguments({
                removedText: 'const total = a.count + b.size;\n',
                addedText: 'const total = add(a.count, b.size);\n',
                helper: {
                    ...helper,
                    body: 'left + right ;',
                },
            }),
            new Map([
                [
                    'left',
                    'a . count',
                ],
                [
                    'right',
                    'b . size',
                ],
            ]),
        );
    });

    it('rejects a call that differs from the removed code outside the body', () => {
        assert.isUndefined(
            findBodyReplacementArguments({
                removedText: 'const total = a.count + b.size;\n',
                addedText: 'const sum = add(a.count, b.size);\n',
                helper: {
                    ...assertHelper(positionalHelper),
                    body: 'left + right ;',
                },
            }),
        );
    });

    it('rejects a call whose substituted body is not what was removed', () => {
        assert.isUndefined(
            findBodyReplacementArguments({
                removedText: 'const total = a.count * b.size;\n',
                addedText: 'const total = add(a.count, b.size);\n',
                helper: {
                    ...helper,
                    body: 'left + right ;',
                },
            }),
        );
    });
});
