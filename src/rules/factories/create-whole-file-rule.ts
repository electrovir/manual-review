import {
    assertValidShape,
    defineShape,
    nonEmptyStringShape,
    nullableShape,
} from 'object-shape-tester';
import {stagePathspecs} from '../../git/stage-pathspecs.js';
import {RulePhase, type Rule} from '../rule-shapes.js';

const wholeFileRuleParamsShape = defineShape({
    name: nonEmptyStringShape(),
    commitMessage: nonEmptyStringShape(),
    /** Git pathspecs, where `*` also matches `/`, so `*.test.ts` matches at any depth. */
    pathspecs: [
        nonEmptyStringShape(),
    ],
    /**
     * Commits only edits to files that already exist, so a brand-new matching file stays up for
     * review. Useful for generated output such as screenshots.
     */
    isTrackedOnly: nullableShape(false),
});

/**
 * Params for {@link createWholeFileRule}.
 *
 * @category Internal
 */
export type WholeFileRuleParams = typeof wholeFileRuleParamsShape.runtimeType;

/**
 * Creates a rule that commits every changed file matching `pathspecs` whole, marked with a
 * `Reviewed: true` trailer.
 *
 * @category Util
 * @example
 *
 * ```ts
 * import {createWholeFileRule} from 'manual-review';
 *
 * createWholeFileRule({
 *     name: 'my-repo/generated-api',
 *     commitMessage: 'Commit the generated API client',
 *     pathspecs: ['src/generated/api/*'],
 * });
 * ```
 */
export function createWholeFileRule(params: Readonly<WholeFileRuleParams>): Rule {
    assertValidShape(params, wholeFileRuleParamsShape, {
        preventExtraKeys: true,
    });
    return {
        name: params.name,
        phase: RulePhase.WholeFiles,
        commitMessage: params.commitMessage,
        addsReviewedTrailer: true,
        run({git, excludePathspecs}) {
            stagePathspecs({
                git,
                pathspecs: params.pathspecs,
                excludePathspecs,
                isTrackedOnly: params.isTrackedOnly ?? undefined,
            });
        },
    };
}
