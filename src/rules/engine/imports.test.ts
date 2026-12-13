import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {splitLines} from '../../git/file-state.js';
import {
    getImportedNames,
    getOrphanedImportLines,
    importsIdentifier,
    parseImports,
    relatedImportLines,
} from './imports.js';

const source = [
    "import fs, {readFile as read, type Stats} from 'node:fs';",
    'import {',
    '    join,',
    "} from 'node:path';",
    "import * as os from 'node:os';",
    '',
    'export const x = 1;',
    '',
].join('\n');

describe(parseImports.name, () => {
    it('parses single-line and multi-line statements', () => {
        assert.deepEquals(
            parseImports(splitLines(source)).map(({start, end, specifier}) => {
                return {
                    start,
                    end,
                    specifier,
                };
            }),
            [
                {
                    start: 0,
                    end: 1,
                    specifier: "'node:fs'",
                },
                {
                    start: 1,
                    end: 4,
                    specifier: "'node:path'",
                },
                {
                    start: 4,
                    end: 5,
                    specifier: "'node:os'",
                },
            ],
        );
    });
});

describe('an import that never reaches its module specifier', () => {
    it('runs to the end of the file and has no specifier', () => {
        assert.deepEquals(
            parseImports(splitLines('import {\n    a,\n')).map(({end, specifier}) => {
                return {
                    end,
                    specifier,
                };
            }),
            [
                {
                    end: 2,
                    specifier: '',
                },
            ],
        );
    });
});

describe(`${parseImports.name} without semicolons`, () => {
    it('ends each statement at its module specifier', () => {
        assert.deepEquals(
            parseImports(
                splitLines(
                    [
                        "import {a} from './a'",
                        'import {',
                        '    b,',
                        "} from './b' // note",
                        "import c from './c.json' with {type: 'json'}",
                        "import d from './d.json' with {type: 'json'};",
                        "import 'side-effect'",
                        '',
                        'export const x = a() + 1',
                        '',
                    ].join('\n'),
                ),
            ).map(({start, end}) => {
                return {
                    start,
                    end,
                };
            }),
            [
                {
                    start: 0,
                    end: 1,
                },
                {
                    start: 1,
                    end: 4,
                },
                {
                    start: 4,
                    end: 5,
                },
                {
                    start: 5,
                    end: 6,
                },
                {
                    start: 6,
                    end: 7,
                },
            ],
        );
    });
});

describe(importsIdentifier.name, () => {
    const [
        fsImport,
        ,
        osImport,
    ] = parseImports(splitLines(source));

    it('matches braced names, with or without type', () => {
        assert.deepEquals(
            [
                importsIdentifier(assertDefined(fsImport), 'Stats'),
                importsIdentifier(assertDefined(fsImport), 'readFile'),
            ],
            [
                true,
                true,
            ],
        );
    });

    it('ignores default imports and absent names', () => {
        assert.deepEquals(
            [
                importsIdentifier(assertDefined(fsImport), 'fs'),
                importsIdentifier(assertDefined(fsImport), 'stat'),
                importsIdentifier(assertDefined(osImport), 'os'),
            ],
            [
                false,
                false,
                false,
            ],
        );
    });
});

function assertDefined<T>(value: T | undefined): T {
    assert.isDefined(value);
    return value;
}

describe(getImportedNames.name, () => {
    it('lists each import form, naming both sides of an alias', () => {
        assert.deepEquals(
            parseImports(splitLines(source)).map((statement) => getImportedNames(statement)),
            [
                [
                    'fs',
                    'readFile',
                    'read',
                    'Stats',
                ],
                ['join'],
                ['os'],
            ],
        );
    });
});

describe(relatedImportLines.name, () => {
    it('pairs a rewritten import with the old statement for the same module', () => {
        assert.deepEquals(
            relatedImportLines({
                state: {
                    oldLines: splitLines(
                        "import {a, b} from './x.js';\nimport {c} from './y.js';\n",
                    ),
                    newLines: splitLines("import {a} from './x.js';\nimport {c} from './y.js';\n"),
                },
                names: ['b'],
                added: new Set([0]),
                removed: new Set([0]),
            }),
            {
                keepAdded: [0],
                dropRemoved: [0],
            },
        );
    });

    it('leaves unrelated modules alone', () => {
        assert.deepEquals(
            relatedImportLines({
                state: {
                    oldLines: splitLines("import {a} from './x.js';\n"),
                    newLines: splitLines("import {b} from './y.js';\n"),
                },
                names: ['zzz'],
                added: new Set([0]),
                removed: new Set([0]),
            }),
            {
                keepAdded: [],
                dropRemoved: [],
            },
        );
    });
});

describe(getOrphanedImportLines.name, () => {
    const oldLines = splitLines(
        [
            "import {used} from './a.js';",
            "import {moved} from './b.js';",
            'export const keep = used;',
            'export const gone = moved;',
            '',
        ].join('\n'),
    );
    const state = {
        oldLines,
        hunks: [
            {
                oldStart: 1,
                oldCount: 1,
                newStart: 1,
                newCount: 0,
            },
        ],
    };

    it('returns removed imports nothing remaining uses', () => {
        assert.deepEquals(getOrphanedImportLines(state, new Set([3])), [1]);
    });

    it('keeps an import a remaining line still uses', () => {
        assert.deepEquals(getOrphanedImportLines(state, new Set()), []);
    });
});
