import {escapeStringForRegExp} from '@augment-vir/common';
import {headBranchPlaceholder, reviewerPlaceholder} from '../config/resolve-config.js';

/**
 * Params for the review branch name functions.
 *
 * @category Internal
 */
export type ReviewBranchTemplateParams = {
    /** The resolved `branchNameTemplate`, which always holds `{head}`. */
    template: string;
    reviewerName: string;
};

/**
 * The review branch for a PR head branch, such as `review__my-feature`.
 *
 * @category Internal
 */
export function buildReviewBranchName({
    template,
    reviewerName,
    headBranch,
}: Readonly<ReviewBranchTemplateParams & {headBranch: string}>) {
    return template
        .replaceAll(reviewerPlaceholder, reviewerName)
        .replaceAll(headBranchPlaceholder, headBranch);
}

/**
 * The PR head branch a review branch was named for, or `undefined` when `branchName` isn't a review
 * branch. The reverse of {@link buildReviewBranchName}.
 *
 * @category Internal
 */
export function findReviewedHeadBranch({
    template,
    reviewerName,
    branchName,
}: Readonly<ReviewBranchTemplateParams & {branchName: string}>) {
    const pattern = template
        .split(headBranchPlaceholder)
        .map((part) => escapeStringForRegExp(part.replaceAll(reviewerPlaceholder, reviewerName)))
        .join('(.+)');
    const match = new RegExp(`^${pattern}$`).exec(branchName);
    /** A template holding `{head}` twice only matches when both spots name the same branch. */
    const heads = match?.slice(1) || [];
    return heads[0] && heads.every((head) => head === heads[0]) ? heads[0] : undefined;
}
