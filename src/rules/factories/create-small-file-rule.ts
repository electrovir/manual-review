import {assertValidShape, defineShape, nonEmptyStringShape} from 'object-shape-tester';
import {splitLines} from '../../git/file-state.js';
import {RulePhase, type Rule} from '../rule-shapes.js';

const smallFileRuleParamsShape = defineShape({
    name: nonEmptyStringShape(),
    commitMessage: nonEmptyStringShape(),
    /** Git pathspecs, where `*` also matches `/`. */
    pathspecs: [
        nonEmptyStringShape(),
    ],
    /** A brand-new file counts every line it has. */
    maxChangedLines: 0,
});

/**
 * Params for {@link createSmallFileRule}.
 *
 * @category Internal
 */
export type SmallFileRuleParams = typeof smallFileRuleParamsShape.runtimeType;

/**
 * Creates a rule that commits a changed file matching `pathspecs` whole when its added plus removed
 * lines are at most `maxChangedLines`, marked with a `Reviewed: true` trailer. Binary files never
 * match.
 *
 * @category Util
 */
export function createSmallFileRule(params: Readonly<SmallFileRuleParams>): Rule {
    assertValidShape(params, smallFileRuleParamsShape, {
        preventExtraKeys: true,
    });
    return {
        name: params.name,
        phase: RulePhase.WholeFiles,
        commitMessage: params.commitMessage,
        addsReviewedTrailer: true,
        run({git, excludePathspecs}) {
            if (!params.pathspecs.length) {
                return;
            }
            const changedPaths = git
                .run([
                    'diff',
                    '--numstat',
                    '--no-renames',
                    '-z',
                    '--',
                    ...params.pathspecs,
                    ...excludePathspecs,
                ])
                .split('\0')
                .filter(Boolean)
                .flatMap((entry) => {
                    const [
                        added,
                        removed,
                        path,
                    ] = entry.split('\t');
                    /** Binary files show `-` for both counts. */
                    if (!path || added === '-' || removed === '-') {
                        return [];
                    }
                    return Number(added) + Number(removed) <= params.maxChangedLines ? [path] : [];
                });
            const untrackedPaths = git
                .runNulSeparated([
                    'ls-files',
                    '--others',
                    '--exclude-standard',
                    '-z',
                    '--',
                    ...params.pathspecs,
                    ...excludePathspecs,
                ])
                .filter((path) => {
                    const contents = git.readFile(path);
                    return (
                        contents != undefined &&
                        !contents.includes('\0') &&
                        splitLines(contents).length <= params.maxChangedLines
                    );
                });
            const paths = [
                ...changedPaths,
                ...untrackedPaths,
            ];
            if (paths.length) {
                git.run([
                    'add',
                    '--all',
                    '--',
                    ...paths,
                ]);
            }
        },
    };
}
