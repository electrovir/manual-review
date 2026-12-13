// cspell:words commentable

import {assertWrap} from '@augment-vir/assert';
import {basename, dirname, extname, join} from 'node:path';
import {
    buildTarget,
    findIndexEntry,
    getAddedLineIndexes,
    getRemovedLineIndexes,
    listChangedFiles,
    splitLines,
} from '../../git/file-state.js';
import {type RepoGit} from '../../git/repo-git.js';
import {stageRebuiltFile} from '../../git/stage-rebuilt-file.js';
import {loadTrackedFileStates} from '../../git/tracked-file-states.js';
import {listFilesMentioning} from '../../git/word-search.js';
import {getLineIndexes} from '../engine/declarations.js';
import {parseImports, type ImportStatement} from '../engine/imports.js';
import {buildReviewNote} from '../engine/review-note.js';
import {RulePhase, type Rule} from '../rule-shapes.js';

const renameThreshold = 0.5;
const textExtensions = [
    '.ts',
    '.js',
    '.tsx',
    '.jsx',
    '.json',
    '.md',
    '.css',
    '.html',
    '.yml',
    '.yaml',
    '.sh',
    '.txt',
    '.sql',
    '.prisma',
];
const commentableExtensions = [
    '.ts',
    '.js',
    '.tsx',
    '.jsx',
];

type Rename = NonNullable<ReturnType<typeof findIndexEntry>> & {
    oldPath: string;
    newPath: string;
    similarity: number;
};

function normalizeLines(text: string) {
    return text
        .split('\n')
        .map((line) => line.replaceAll(/\s+/g, ''))
        .filter((line) => line !== '');
}

function countLines(lines: ReadonlyArray<string>) {
    return lines.reduce(
        (counts, line) => counts.set(line, (counts.get(line) ?? 0) + 1),
        new Map<string, number>(),
    );
}

function scoreSimilarity({oldText, newText}: Readonly<{oldText: string; newText: string}>) {
    const oldLines = normalizeLines(oldText);
    const newLines = normalizeLines(newText);
    if (!oldLines.length && !newLines.length) {
        return 1;
    }
    const newCounts = countLines(newLines);
    const sharedCount = [...countLines(oldLines)].reduce(
        (
            sum,
            [
                line,
                count,
            ],
        ) => sum + Math.min(count, newCounts.get(line) ?? 0),
        0,
    );
    return (2 * sharedCount) / (oldLines.length + newLines.length);
}

function listDeletedFiles({
    git,
    excludePathspecs,
}: Readonly<{git: RepoGit; excludePathspecs: ReadonlyArray<string>}>) {
    return git
        .runNulSeparated([
            'diff',
            '--name-only',
            '--diff-filter=D',
            '-z',
            '--',
            '.',
            ...excludePathspecs,
        ])
        .filter((path) => !git.fileExists(path));
}

function listUntrackedFiles({
    git,
    excludePathspecs,
}: Readonly<{git: RepoGit; excludePathspecs: ReadonlyArray<string>}>) {
    return git.runNulSeparated([
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        '.',
        ...excludePathspecs,
    ]);
}

function findRenames({
    git,
    excludePathspecs,
}: Readonly<{git: RepoGit; excludePathspecs: ReadonlyArray<string>}>) {
    const ordinaryDeleted = listDeletedFiles({
        git,
        excludePathspecs,
    });
    const ordinaryUntracked = listUntrackedFiles({
        git,
        excludePathspecs,
    });
    const deleted = listDeletedFiles({
        git,
        excludePathspecs: [],
    });
    const untracked = listUntrackedFiles({
        git,
        excludePathspecs: [],
    });
    const untrackedFiles = untracked.map((newPath) => {
        return {
            newPath,
            newHash: git
                .run([
                    'hash-object',
                    '--',
                    newPath,
                ])
                .trim(),
            newText: textExtensions.includes(extname(newPath)) ? git.readFile(newPath) || '' : '',
        };
    });
    const candidates = deleted.flatMap((oldPath) => {
        const entry = findIndexEntry(git, oldPath);
        if (!entry) {
            return [];
        }
        const oldText = git.run([
            'cat-file',
            'blob',
            entry.blobHash,
        ]);
        return untrackedFiles
            .filter(({newPath}) => {
                return (
                    extname(newPath) === extname(oldPath) &&
                    ordinaryUntracked.includes(newPath) === ordinaryDeleted.includes(oldPath)
                );
            })
            .map(({newPath, newHash, newText}): Rename => {
                return {
                    ...entry,
                    oldPath,
                    newPath,
                    similarity:
                        newHash === entry.blobHash
                            ? 1
                            : textExtensions.includes(extname(newPath))
                              ? scoreSimilarity({
                                    oldText,
                                    newText,
                                })
                              : 0,
                };
            })
            .filter((candidate) => candidate.similarity >= renameThreshold);
    });
    return candidates
        .toSorted((left, right) => right.similarity - left.similarity)
        .reduce<Rename[]>((chosen, candidate) => {
            return chosen.some((existing) => {
                return (
                    existing.oldPath === candidate.oldPath || existing.newPath === candidate.newPath
                );
            })
                ? chosen
                : [
                      ...chosen,
                      candidate,
                  ];
        }, []);
}

function doesSpecifierPointAt({
    specifier,
    fromPath,
    targetPath,
}: Readonly<{specifier: string; fromPath: string; targetPath: string}>) {
    const bare = specifier.replaceAll(/^['"]|['"]$/g, '').replace(/\.js$/, '');
    const target = targetPath.replace(/\.[^.]+$/, '');
    if (basename(bare) !== basename(target)) {
        return false;
    } else if (bare.startsWith('.')) {
        return join(dirname(fromPath), bare).replaceAll('\\', '/') === target;
    } else {
        /** A workspace-alias specifier is matched by its path after `src/`. */
        return bare.endsWith(`/${target.split('/src/').slice(1).join('/src/')}`);
    }
}

/**
 * Stages, in other changed files, imports whose only change is the specifier pointing to the new
 * path.
 */
function stageImportRewrites({
    git,
    excludePathspecs,
    rename,
}: Readonly<{git: RepoGit; excludePathspecs: ReadonlyArray<string>; rename: Rename}>) {
    return loadTrackedFileStates({
        git,
        paths: listChangedFiles({
            git,
            excludePathspecs,
        }),
    })
        .filter((state) => {
            const added = new Set(getAddedLineIndexes(state));
            const removed = getRemovedLineIndexes(state);
            const removedImports = parseImports(state.oldLines).filter((statement) => {
                return (
                    getLineIndexes(statement).every((index) => removed.has(index)) &&
                    doesSpecifierPointAt({
                        specifier: statement.specifier,
                        fromPath: state.path,
                        targetPath: rename.oldPath,
                    })
                );
            });
            const addedImports = parseImports(state.newLines).filter((statement) => {
                return (
                    getLineIndexes(statement).every((index) => added.has(index)) &&
                    doesSpecifierPointAt({
                        specifier: statement.specifier,
                        fromPath: state.path,
                        targetPath: rename.newPath,
                    })
                );
            });
            const pairs = removedImports.reduce<
                {oldStatement: ImportStatement; newStatement: ImportStatement}[]
            >((chosen, oldStatement) => {
                const newStatement = addedImports.find((candidate) => {
                    return (
                        !chosen.some((pair) => pair.newStatement === candidate) &&
                        oldStatement.text.replace(oldStatement.specifier, '') ===
                            candidate.text.replace(candidate.specifier, '')
                    );
                });
                return newStatement
                    ? [
                          ...chosen,
                          {
                              oldStatement,
                              newStatement,
                          },
                      ]
                    : chosen;
            }, []);
            if (!pairs.length) {
                return false;
            }
            return stageRebuiltFile({
                git,
                state,
                target: assertWrap.isDefined(
                    buildTarget({
                        state,
                        keepAdded: new Set(
                            pairs.flatMap(({newStatement}) => getLineIndexes(newStatement)),
                        ),
                        dropRemoved: new Set(
                            pairs.flatMap(({oldStatement}) => getLineIndexes(oldStatement)),
                        ),
                    }),
                ),
            });
        })
        .map((state) => state.path);
}

/**
 * The blob to commit at the new path: the old content, with the review note on top when the file
 * takes `//` comments.
 */
function writeCommittedBlob({git, rename}: Readonly<{git: RepoGit; rename: Rename}>) {
    if (!commentableExtensions.includes(extname(rename.newPath))) {
        return rename.blobHash;
    }
    const stem = basename(rename.newPath).replace(/\.[^.]+$/, '');
    const importerCount = listFilesMentioning(git, stem).filter((path) => {
        return (
            path !== rename.newPath &&
            parseImports(splitLines(assertWrap.isDefined(git.readFile(path)))).some((statement) => {
                return doesSpecifierPointAt({
                    specifier: statement.specifier,
                    fromPath: path,
                    targetPath: rename.newPath,
                });
            })
        );
    }).length;
    const note = buildReviewNote(
        `${basename(rename.newPath)} was renamed from ${rename.oldPath}. ${importerCount} file${importerCount === 1 ? '' : 's'} import it.`,
    );
    const oldText = git.run([
        'cat-file',
        'blob',
        rename.blobHash,
    ]);
    return git.writeBlob(`${note}${oldText}`);
}

/**
 * Commits, one commit per file, each deleted file that reappears as a new file of the same
 * extension with similar content (the share of non-blank lines they have in common, ignoring
 * whitespace). An identical file counts as a rename at any extension. The commit holds the OLD
 * content at the new path, plus any import in other changed files whose only change is the module
 * specifier pointing from the old path to the new one, so the reviewer reads only the edits made
 * along with the rename.
 *
 * A renamed JS or TS file is committed with a `// REVIEW NOTE:` line on top. The working tree is
 * untouched, so the note shows in the remaining diff as a removed first line.
 *
 * Pairs an `alwaysReview` file too when its new path is also `alwaysReview`: the commit holds none
 * of the file's edits, so all of them are still read. A file that moved into or out of
 * `alwaysReview` is left unpaired, since a rename to an ordinary path would hand its edits to the
 * other rules. Only the import updates in other files skip `alwaysReview` files.
 *
 * @category Util
 */
export const fileRenamesRule: Rule = {
    name: 'generic/file-renames',
    phase: RulePhase.WholeFiles,
    run({git, excludePathspecs}) {
        findRenames({
            git,
            excludePathspecs,
        }).forEach((rename) => {
            git.run([
                'rm',
                '--cached',
                '--quiet',
                '--',
                rename.oldPath,
            ]);
            git.run([
                'update-index',
                '--add',
                '--cacheinfo',
                `${rename.mode},${writeCommittedBlob({
                    git,
                    rename,
                })},${rename.newPath}`,
            ]);
            const importPaths = stageImportRewrites({
                git,
                excludePathspecs,
                rename,
            });
            git.run([
                'commit',
                '--quiet',
                '--no-verify',
                '-m',
                `Rename ${rename.oldPath} to ${rename.newPath}`,
                '-m',
                [
                    `Similarity ${Math.round(rename.similarity * 100)}%. Committed with the old content; edits to the file are left for review.`,
                    importPaths.length
                        ? `Import specifiers updated in: ${importPaths.join(', ')}.`
                        : '',
                ]
                    .filter(Boolean)
                    .join(' '),
            ]);
        });
    },
};
