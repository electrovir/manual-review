import {type FileState, loadFileState} from './file-state.js';
import {type RepoGit} from './repo-git.js';

/**
 * A changed file that already exists in the index, so there is an index version to rebuild.
 *
 * @category Internal
 */
export type TrackedFileState = FileState & {blobHash: string};

/**
 * Loads each path's state, skipping paths that are untracked or in neither the index nor the
 * working tree.
 *
 * @category Internal
 */
export function loadTrackedFileStates({
    git,
    paths,
}: Readonly<{
    git: RepoGit;
    paths: ReadonlyArray<string>;
}>) {
    return paths.flatMap((path) => {
        const state = loadFileState(git, path);
        return state?.blobHash == undefined
            ? []
            : [
                  {
                      ...state,
                      blobHash: state.blobHash,
                  },
              ];
    });
}
