import {assertValidShape, defineShape, enumShape, nonEmptyStringShape} from 'object-shape-tester';
import ts from 'typescript';
import {
    buildTarget,
    getAddedLineIndexes,
    getRemovedLineIndexes,
    listChangedFiles,
} from '../../git/file-state.js';
import {stageRebuiltFile} from '../../git/stage-rebuilt-file.js';
import {loadTrackedFileStates} from '../../git/tracked-file-states.js';
import {dropTrailingCommas, tokenizeCode} from '../engine/code-tokens.js';
import {RulePhase, type Rule} from '../rule-shapes.js';

/**
 * What kind of code a link in a chain matches.
 *
 * @category Util
 */
export enum CodeNodeKind {
    /**
     * A call to a function with this name, such as `track(...)` or `analytics.track(...)`. A
     * curried call like `name<T>()(...)` also counts, so its arguments are inside the match.
     */
    Call = 'call',
    /** An object property or method with this name, such as `name: value` or `name() {}`. */
    Property = 'property',
    /** A name pulled out of a destructured function parameter, such as `name` in `({name}) => {}`. */
    Parameter = 'parameter',
    /** A named import, such as `name` in `import {name} from '...'`. */
    Import = 'import',
}

/**
 * One named piece of code in a chain.
 *
 * @category Internal
 */
export const codeChainLinkShape = defineShape({
    /**
     * The identifier as written in the code. Matching is by name only, so an aliased import won't
     * match.
     */
    name: nonEmptyStringShape(),
    kind: enumShape(CodeNodeKind),
});

const ignoredCodeRuleParamsShape = defineShape({
    name: nonEmptyStringShape(),
    commitMessage: nonEmptyStringShape(),
    /**
     * Each chain is a list of links. Every link must appear somewhere inside the previous one, at
     * any depth, like `a b` in CSS. Only the last link is staged. The earlier links just narrow
     * where it counts.
     */
    chains: [
        [
            codeChainLinkShape,
        ],
    ],
});

/**
 * Params for {@link createIgnoredCodeRule}.
 *
 * @category Internal
 */
export type IgnoredCodeRuleParams = typeof ignoredCodeRuleParamsShape.runtimeType;

type CodeChainLink = typeof codeChainLinkShape.runtimeType;

type TextRange = {
    start: number;
    end: number;
};

function getCalleeName(expression: ts.Expression): string | undefined {
    if (ts.isIdentifier(expression)) {
        return expression.text;
    } else if (ts.isPropertyAccessExpression(expression)) {
        return expression.name.text;
    } else if (ts.isCallExpression(expression)) {
        /** Recursion is why this function's return type is annotated. */
        return getCalleeName(expression.expression);
    } else {
        return undefined;
    }
}

function getPropertyName(node: ts.Node): string | undefined {
    return ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : undefined;
}

function isParameterPattern(pattern: ts.Node): boolean {
    const {parent} = pattern;
    return (
        ts.isParameter(parent) || (ts.isBindingElement(parent) && isParameterPattern(parent.parent))
    );
}

const nodeMatchers: Record<CodeNodeKind, (node: ts.Node, name: string) => boolean> = {
    [CodeNodeKind.Call](node, name) {
        return ts.isCallExpression(node) && getCalleeName(node.expression) === name;
    },
    [CodeNodeKind.Property](node, name) {
        return (
            (ts.isPropertyAssignment(node) ||
                ts.isMethodDeclaration(node) ||
                ts.isPropertyDeclaration(node)) &&
            getPropertyName(node.name) === name
        );
    },
    [CodeNodeKind.Parameter](node, name) {
        return (
            ts.isBindingElement(node) &&
            ts.isObjectBindingPattern(node.parent) &&
            isParameterPattern(node.parent) &&
            (node.propertyName
                ? getPropertyName(node.propertyName)
                : getPropertyName(node.name)) === name
        );
    },
    [CodeNodeKind.Import](node, name) {
        return ts.isImportSpecifier(node) && !node.propertyName && node.name.text === name;
    },
};

function withTrailingComma(node: ts.Node, text: string) {
    const comma = /^\s*,/.exec(text.slice(node.end));
    return {
        start: node.getStart(),
        end: node.end + (comma ? comma[0].length : 0),
    };
}

/** What gets erased along with a match, so the code around it stays well formed. */
const eraseRanges: Record<CodeNodeKind, (node: ts.Node, text: string) => TextRange> = {
    [CodeNodeKind.Call](node, text) {
        const {parent} = node;
        const interpolationStart = text.slice(0, node.getStart()).search(/\$\{\s*$/);
        if (ts.isTemplateSpan(parent) && interpolationStart >= 0) {
            return {
                start: interpolationStart,
                /** The span's literal starts at its `}`. */
                end: parent.literal.getStart() + 1,
            };
        }
        return ts.isExpressionStatement(parent)
            ? {
                  start: parent.getStart(),
                  end: parent.end,
              }
            : {
                  start: node.getStart(),
                  end: node.end,
              };
    },
    [CodeNodeKind.Property]: withTrailingComma,
    [CodeNodeKind.Parameter]: withTrailingComma,
    [CodeNodeKind.Import](node, text) {
        const importDeclaration = node.parent.parent.parent;
        const importClause = node.parent.parent;
        return ts.isImportClause(importClause) &&
            ts.isImportDeclaration(importDeclaration) &&
            !importClause.name &&
            ts.isNamedImports(node.parent) &&
            node.parent.elements.length === 1
            ? {
                  start: importDeclaration.getStart(),
                  end: importDeclaration.end,
              }
            : withTrailingComma(node, text);
    },
};

function getChildNodes(node: ts.Node) {
    const children: ts.Node[] = [];
    ts.forEachChild(node, (child) => {
        children.push(child);
    });
    return children;
}

/** Whether the chain's last link matches `node` with every earlier link among its ancestors. */
function isChainMatch({
    chain,
    node,
    ancestors,
}: Readonly<{
    chain: ReadonlyArray<CodeChainLink>;
    node: ts.Node;
    ancestors: ReadonlyArray<ts.Node>;
}>) {
    const lastLink = chain.at(-1);
    if (!lastLink || !nodeMatchers[lastLink.kind](node, lastLink.name)) {
        return false;
    }
    return (
        chain.slice(0, -1).reduce((fromIndex, link) => {
            const index = ancestors.findIndex((ancestor, ancestorIndex) => {
                return ancestorIndex >= fromIndex && nodeMatchers[link.kind](ancestor, link.name);
            });
            return fromIndex < 0 || index < 0 ? -1 : index + 1;
        }, 0) >= 0
    );
}

function findErasedRanges({
    path,
    text,
    chains,
}: Readonly<{
    path: string;
    text: string;
    chains: ReadonlyArray<ReadonlyArray<CodeChainLink>>;
}>) {
    const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);

    function visit(node: ts.Node, ancestors: ReadonlyArray<ts.Node>): TextRange[] {
        const ownRanges = chains.flatMap((chain) => {
            const lastLink = chain.at(-1);
            return lastLink &&
                isChainMatch({
                    chain,
                    node,
                    ancestors,
                })
                ? [eraseRanges[lastLink.kind](node, sourceFile.text)]
                : [];
        });
        return [
            ...ownRanges,
            ...getChildNodes(node).flatMap((child) => {
                return visit(child, [
                    ...ancestors,
                    node,
                ]);
            }),
        ];
    }

    return visit(sourceFile, []);
}

function getHunkRemainder({
    lines,
    start,
    count,
    ranges,
}: Readonly<{
    lines: ReadonlyArray<string>;
    start: number;
    count: number;
    ranges: ReadonlyArray<TextRange>;
}>) {
    const offset = lines.slice(0, start).join('').length;
    const text = lines.slice(start, start + count).join('');
    const hunkRanges = ranges
        .map((range) => {
            return {
                start: Math.max(range.start - offset, 0),
                end: Math.min(range.end - offset, text.length),
            };
        })
        .filter((range) => range.end > range.start);
    return {
        hasMatch: hunkRanges.length > 0,
        tokens: dropTrailingCommas(
            tokenizeCode(
                text
                    .split('')
                    .map((character, index) => {
                        return hunkRanges.some((range) => index >= range.start && index < range.end)
                            ? ' '
                            : character;
                    })
                    .join(''),
            ).map((token) => token.replaceAll(/\s+/g, '')),
        ).join('\0'),
    };
}

/**
 * Creates a rule that stages the hunks of changed JS and TS files whose only difference is
 * plumbing: code matched by one of the `chains`. Both versions of a hunk are parsed with the
 * TypeScript parser, the matched code is erased from each, and the hunk stages when the rest is the
 * same code. A match that arrives inside a hunk of other changes leaves the hunk for review.
 *
 * Erasing takes the surrounding syntax along: a call that fills a whole template interpolation or a
 * whole statement takes the `${}` or the statement with it, a property, destructured parameter, or
 * import specifier takes its trailing comma, and a lone import specifier takes its whole import.
 *
 * @category Util
 * @example
 *
 * ```ts
 * import {CodeNodeKind, createIgnoredCodeRule} from 'manual-review';
 *
 * createIgnoredCodeRule({
 *     name: 'my-set/analytics-calls',
 *     commitMessage: 'Commit analytics calls',
 *     chains: [[{name: 'track', kind: CodeNodeKind.Call}]],
 * });
 * ```
 */
export function createIgnoredCodeRule(params: Readonly<IgnoredCodeRuleParams>): Rule {
    assertValidShape(params, ignoredCodeRuleParamsShape, {
        preventExtraKeys: true,
    });
    if (params.chains.some((chain) => !chain.length)) {
        throw new Error(`Rule '${params.name}' has an empty chain.`);
    }

    return {
        name: params.name,
        phase: RulePhase.Cleanup,
        commitMessage: params.commitMessage,
        addsReviewedTrailer: true,
        run({git, excludePathspecs}) {
            loadTrackedFileStates({
                git,
                paths: listChangedFiles({
                    git,
                    excludePathspecs,
                }),
            }).forEach((state) => {
                const oldRanges = findErasedRanges({
                    path: state.path,
                    text: state.oldLines.join(''),
                    chains: params.chains,
                });
                const newRanges = findErasedRanges({
                    path: state.path,
                    text: state.newLines.join(''),
                    chains: params.chains,
                });
                const accepted = state.hunks.filter((hunk) => {
                    const oldSide = getHunkRemainder({
                        lines: state.oldLines,
                        start: hunk.oldStart,
                        count: hunk.oldCount,
                        ranges: oldRanges,
                    });
                    const newSide = getHunkRemainder({
                        lines: state.newLines,
                        start: hunk.newStart,
                        count: hunk.newCount,
                        ranges: newRanges,
                    });
                    return (
                        (oldSide.hasMatch || newSide.hasMatch) && oldSide.tokens === newSide.tokens
                    );
                });
                if (!accepted.length) {
                    return;
                }
                const target = buildTarget({
                    state,
                    keepAdded: new Set(
                        getAddedLineIndexes({
                            hunks: accepted,
                        }),
                    ),
                    dropRemoved: getRemovedLineIndexes({
                        hunks: accepted,
                    }),
                });
                if (target) {
                    stageRebuiltFile({
                        git,
                        state,
                        target,
                    });
                }
            });
        },
    };
}
