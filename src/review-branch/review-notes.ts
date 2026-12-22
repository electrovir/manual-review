import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {type RepoGit} from '../git/repo-git.js';

/**
 * Facts about one review that live in the git dir, so they stay out of the working tree and belong
 * to one worktree. Each is keyed by the PR's head branch.
 *
 * @category Internal
 */
export enum ReviewNote {
    /** The commit the PR's changes are diffed against: the merge base with the PR's base branch. */
    ReviewBase = 'review-base',
    /** The PR head commit the review branch was built from, which the reviewer is reading. */
    ReviewedHead = 'reviewed-head',
    /**
     * The rules config's `markerTriggers`, as JSON, for every command but `submit`, which loads the
     * config. Missing until the rules config loads.
     */
    MarkerTriggers = 'marker-triggers',
}

function getNotePath({git, note, headBranch}: Readonly<ReviewNoteParams>) {
    /** A branch name may hold `/`, which would otherwise become a directory. */
    return join(git.gitDir(), 'manual-review', note, encodeURIComponent(headBranch));
}

/**
 * Params shared by the review note functions.
 *
 * @category Internal
 */
export type ReviewNoteParams = {
    git: RepoGit;
    note: ReviewNote;
    headBranch: string;
};

/**
 * A note's trimmed contents, or `undefined` when it isn't written or is empty.
 *
 * @category Internal
 */
export async function readReviewNote(params: Readonly<ReviewNoteParams>) {
    try {
        return (await readFile(getNotePath(params), 'utf8')).trim() || undefined;
    } catch {
        return undefined;
    }
}

/** @category Internal */
export async function writeReviewNote({
    value,
    ...params
}: Readonly<ReviewNoteParams & {value: string}>) {
    const path = getNotePath(params);
    await mkdir(dirname(path), {
        recursive: true,
    });
    await writeFile(path, `${value}\n`);
}

/** @category Internal */
export async function removeReviewNote(params: Readonly<ReviewNoteParams>) {
    await rm(getNotePath(params), {
        force: true,
    });
}
