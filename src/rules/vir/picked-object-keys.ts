import {assertWrap, check} from '@augment-vir/assert';
import {getObjectTypedEntries} from '@augment-vir/common';
import {commitTargets} from '../../git/commit-targets.js';
import {
    buildTarget,
    getAddedLineIndexes,
    getRemovedLineIndexes,
    listChangedFiles,
    loadFileState,
    type FileState,
    type Hunk,
} from '../../git/file-state.js';
import {buildReviewNote} from '../engine/review-note.js';
import {RulePhase, type Rule} from '../rule-shapes.js';

enum ObjectPicker {
    PickObjectKeys = 'pickObjectKeys',
    SelectFrom = 'selectFrom',
}

const sourcePattern = String.raw`[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*`;

const pickerCallParsers: Record<
    ObjectPicker,
    {
        callPattern: RegExp;
        keyPattern: RegExp;
    }
> = {
    [ObjectPicker.PickObjectKeys]: {
        callPattern: new RegExp(
            String.raw`^(?<prefix>[^{}]*?)pickObjectKeys\((?<source>${sourcePattern}),\[(?<keys>[^\]]*)\]\)(?<suffix>[^{}]*)$`,
        ),
        keyPattern: /^(['"])(?<key>[A-Za-z_$][\w$]*)\1$/,
    },
    [ObjectPicker.SelectFrom]: {
        callPattern: new RegExp(
            String.raw`^(?<prefix>[^{}]*?)selectFrom\((?<source>${sourcePattern}),\{(?<keys>[^{}]*)\}\)(?<suffix>[^{}]*)$`,
        ),
        keyPattern: /^(?<key>[A-Za-z_$][\w$]*):true$/,
    },
};

const copiedFieldPattern = new RegExp(
    String.raw`^(?<key>[A-Za-z_$][\w$]*):(?<source>${sourcePattern})\.\k<key>$`,
);

/** The code with whitespace collapsed and dropped wherever it sits next to punctuation. */
function compact(lines: ReadonlyArray<string>) {
    return lines
        .join(' ')
        .replaceAll(/\s+/g, ' ')
        .replaceAll(/ ?([{}()[\],:;.?<>=]) ?/g, '$1')
        .trim();
}

function splitEntries(list: string) {
    return list.split(',').filter((entry) => entry !== '');
}

function parseIdentityLiteral(code: string) {
    const groups = /^(?<prefix>[^{}]*)\{(?<fields>[^{}]*)\}(?<suffix>[^{}]*)$/.exec(code)?.groups;
    if (!groups) {
        return undefined;
    }
    const fields = splitEntries(assertWrap.isDefined(groups['fields'])).map(
        (field) => copiedFieldPattern.exec(field)?.groups,
    );
    const source = fields[0]?.['source'];
    if (!source || fields.some((field) => field?.['source'] !== source)) {
        return undefined;
    }
    return {
        prefix: assertWrap.isDefined(groups['prefix']),
        source,
        keys: fields.map((field) => assertWrap.isDefined(field?.['key'])),
        suffix: assertWrap.isDefined(groups['suffix']),
    };
}

function parsePickCall(code: string) {
    return getObjectTypedEntries(pickerCallParsers).flatMap(
        ([
            picker,
            {callPattern, keyPattern},
        ]) => {
            const groups = callPattern.exec(code)?.groups;
            if (!groups) {
                return [];
            }
            const keys = splitEntries(assertWrap.isDefined(groups['keys'])).map(
                (entry) => keyPattern.exec(entry)?.groups?.['key'],
            );
            return keys.every(check.isTruthy)
                ? [
                      {
                          picker,
                          prefix: assertWrap.isDefined(groups['prefix']),
                          source: assertWrap.isDefined(groups['source']),
                          keys,
                          suffix: assertWrap.isDefined(groups['suffix']),
                      },
                  ]
                : [];
        },
    )[0];
}

function isSameKeySet({
    left,
    right,
}: Readonly<{left: ReadonlyArray<string>; right: ReadonlyArray<string>}>) {
    const leftSet = new Set(left);
    return (
        leftSet.size === left.length &&
        leftSet.size === new Set(right).size &&
        right.every((key) => leftSet.has(key))
    );
}

function parsePickedHunk(state: Readonly<FileState>, hunk: Readonly<Hunk>) {
    const literal = parseIdentityLiteral(
        compact(state.oldLines.slice(hunk.oldStart, hunk.oldStart + hunk.oldCount)),
    );
    const call = parsePickCall(
        compact(state.newLines.slice(hunk.newStart, hunk.newStart + hunk.newCount)),
    );
    return literal &&
        call &&
        literal.prefix.trim() === call.prefix.trim() &&
        literal.suffix === call.suffix &&
        literal.source === call.source &&
        isSameKeySet({
            left: literal.keys,
            right: call.keys,
        })
        ? call
        : undefined;
}

function buildPickTarget(state: Readonly<FileState>) {
    const accepted = state.hunks.flatMap((hunk) => {
        const picked = parsePickedHunk(state, hunk);
        return picked
            ? [
                  {
                      hunk,
                      picked,
                  },
              ]
            : [];
    });
    if (!accepted.length) {
        return undefined;
    }
    return buildTarget({
        state,
        keepAdded: new Set(
            getAddedLineIndexes({
                hunks: accepted.map(({hunk}) => hunk),
            }),
        ),
        dropRemoved: getRemovedLineIndexes({
            hunks: accepted.map(({hunk}) => hunk),
        }),
        replaceAdded: new Map(
            accepted.map(({hunk, picked}) => {
                const firstLine = assertWrap.isDefined(state.newLines[hunk.newStart]);
                return [
                    hunk.newStart,
                    [
                        buildReviewNote(
                            `Changed this line to use ${picked.picker}.`,
                            assertWrap.isDefined(/^\s*/.exec(firstLine))[0],
                        ),
                        firstLine,
                    ],
                ];
            }),
        ),
    });
}

/**
 * Commits an object literal that copied each field from the same-named field of one source (`{a:
 * policy.a, b: policy.b}`) and became `pickObjectKeys(policy, ['a', 'b'])` or `selectFrom(policy,
 * {a: true, b: true})`. A hunk qualifies only when its removed lines are exactly that literal and
 * its added lines exactly that call, with the same source, the same key set, and the same code on
 * either side of it (`return `, `const x = `, the closing `;`). The commit carries the call with a
 * review note above it, so the reviewer sees only the note.
 *
 * @category Util
 */
export const pickedObjectKeysRule: Rule = {
    name: 'vir/picked-object-keys',
    phase: RulePhase.Cleanup,
    run({git, excludePathspecs}) {
        const targets = listChangedFiles({
            git,
            excludePathspecs,
        }).flatMap((path) => {
            const state = loadFileState(git, path);
            const target = state?.blobHash == undefined ? undefined : buildPickTarget(state);
            return state && target
                ? [
                      {
                          state,
                          target,
                      },
                  ]
                : [];
        });
        if (targets.length) {
            commitTargets({
                git,
                targets,
                message: 'Commit object literals turned into pickObjectKeys or selectFrom',
            });
        }
    },
};
