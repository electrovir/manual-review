import {findIndexEntry, type FileState} from './file-state.js';
import {type RepoGit} from './repo-git.js';

/**
 * Puts a rebuilt version of a tracked file in the index, leaving the working tree alone. Does
 * nothing when the index entry no longer matches the version `state` was read from.
 *
 * @category Internal
 * @returns Whether the file was staged.
 */
export function stageRebuiltFile({
    git,
    state,
    target,
}: Readonly<{
    git: RepoGit;
    state: Readonly<FileState>;
    target: ReadonlyArray<string>;
}>) {
    if (findIndexEntry(git, state.path)?.blobHash !== state.blobHash) {
        return false;
    }
    const targetHash = git.writeBlob(target.join(''));
    git.run([
        'update-index',
        '--cacheinfo',
        `${state.mode},${targetHash},${state.path}`,
    ]);
    return true;
}
