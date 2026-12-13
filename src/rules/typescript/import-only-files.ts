import {
    findIndexEntry,
    getAddedLineIndexes,
    getRemovedLineIndexes,
    listChangedFiles,
} from '../../git/file-state.js';
import {loadTrackedFileStates} from '../../git/tracked-file-states.js';
import {RulePhase, type Rule} from '../rule-shapes.js';
import {getImportOnlyLines} from './imports.js';

/**
 * Stages, whole, every changed file whose only changes are import statements and removed `// REVIEW
 * NOTE:` lines an earlier rule wrote, since a file the PR only re-imported has nothing in it for
 * the reviewer to read. Unlike `importsRule`, this is always on.
 *
 * @category Util
 */
export const importOnlyFilesRule: Rule = {
    name: 'typescript/import-only-files',
    phase: RulePhase.WholeFiles,
    commitMessage: 'Commit files with only import and review note changes',
    addsReviewedTrailer: true,
    run({git, excludePathspecs}) {
        loadTrackedFileStates({
            git,
            paths: listChangedFiles({
                git,
                excludePathspecs,
            }),
        })
            .filter((state) => {
                const {keepAdded, dropRemoved} = getImportOnlyLines({
                    state,
                    allowRemovedReviewNotes: true,
                });
                return (
                    keepAdded.size + dropRemoved.size > 0 &&
                    keepAdded.size === getAddedLineIndexes(state).length &&
                    dropRemoved.size === getRemovedLineIndexes(state).size &&
                    findIndexEntry(git, state.path)?.blobHash === state.blobHash
                );
            })
            .forEach(({path}) => {
                git.run([
                    'add',
                    '--',
                    path,
                ]);
            });
    },
};
