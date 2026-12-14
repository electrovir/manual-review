import {assertWrap} from '@augment-vir/assert';
import {
    buildTarget,
    getAddedLineIndexes,
    getRemovedLineIndexes,
    listChangedFiles,
} from '../../git/file-state.js';
import {stageRebuiltFile} from '../../git/stage-rebuilt-file.js';
import {loadTrackedFileStates} from '../../git/tracked-file-states.js';
import {RulePhase, type Rule} from '../rule-shapes.js';

type DependencyLine = {
    index: number;
    /** The dependency section the line sits in, such as `devDependencies`. */
    section: string;
    name: string;
    prefix: string;
    version: ReadonlyArray<number>;
};

const dependencyLinePattern = /^\s*"([^"]+)":\s*"([\^~]?)(\d+)\.(\d+)\.(\d+)",?\s*$/;

const dependencySectionPattern =
    /^\s*"(dependencies|devDependencies|peerDependencies|optionalDependencies)":\s*\{\s*$/;

function getIndent(line: string) {
    return line.length - line.trimStart().length;
}

/** The dependency section holding the line at `index`, found as its nearest less-indented line. */
function findDependencySection(lines: ReadonlyArray<string>, index: number) {
    const indent = getIndent(assertWrap.isDefined(lines[index]));
    return lines
        .slice(0, index)
        .findLast((line) => line.trim() !== '' && getIndent(line) < indent)
        ?.match(dependencySectionPattern)?.[1];
}

function parseDependencyLine(lines: ReadonlyArray<string>, index: number) {
    const match = dependencyLinePattern.exec(assertWrap.isDefined(lines[index]));
    const section = findDependencySection(lines, index);
    return match && section
        ? [
              {
                  index,
                  section,
                  name: assertWrap.isDefined(match[1]),
                  prefix: assertWrap.isDefined(match[2]),
                  version: [
                      Number(match[3]),
                      Number(match[4]),
                      Number(match[5]),
                  ],
              },
          ]
        : [];
}

function isUpgrade({
    before,
    after,
}: Readonly<{before: Readonly<DependencyLine>; after: Readonly<DependencyLine>}>) {
    if (before.prefix !== after.prefix) {
        return false;
    }
    const difference = before.version
        .map((part, index) => assertWrap.isDefined(after.version[index]) - part)
        .find((delta) => delta !== 0);
    return difference != undefined && difference > 0;
}

/**
 * Stages the version bumps in every changed `package.json`: a dependency whose range prefix is
 * unchanged and whose version went up by any amount, major bumps included. New and removed
 * dependencies, downgrades, prefix changes, and every other edit stay for review. When at least one
 * bump is staged, every changed `package-lock.json` is staged whole alongside it.
 *
 * @category Util
 */
export const packageBumpsRule: Rule = {
    name: 'npm/package-bumps',
    phase: RulePhase.WholeFiles,
    commitMessage: 'Commit package version bumps',
    run({git, excludePathspecs}) {
        const isBumpStaged = loadTrackedFileStates({
            git,
            paths: listChangedFiles({
                git,
                extensions: [
                    'package.json',
                ],
                excludePathspecs,
            }),
        })
            .map((state) => {
                const removed = [...getRemovedLineIndexes(state)].flatMap((index) => {
                    return parseDependencyLine(state.oldLines, index);
                });
                const added = getAddedLineIndexes(state).flatMap((index) => {
                    return parseDependencyLine(state.newLines, index);
                });
                const bumps = removed.flatMap((before) => {
                    const after = added.find((candidate) => {
                        return (
                            candidate.section === before.section && candidate.name === before.name
                        );
                    });
                    return after &&
                        isUpgrade({
                            before,
                            after,
                        })
                        ? [
                              {
                                  before,
                                  after,
                              },
                          ]
                        : [];
                });
                const target = bumps.length
                    ? buildTarget({
                          state,
                          keepAdded: new Set(bumps.map(({after}) => after.index)),
                          dropRemoved: new Set(bumps.map(({before}) => before.index)),
                      })
                    : undefined;
                return (
                    target &&
                    stageRebuiltFile({
                        git,
                        state,
                        target,
                    })
                );
            })
            .some(Boolean);
        if (!isBumpStaged) {
            return;
        }

        const lockFiles = listChangedFiles({
            git,
            extensions: [
                'package-lock.json',
            ],
            excludePathspecs,
        });
        if (lockFiles.length) {
            git.run([
                'add',
                '--',
                ...lockFiles,
            ]);
        }
    },
};
