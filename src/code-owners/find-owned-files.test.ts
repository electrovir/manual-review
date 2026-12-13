import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    ChangedFileStatus,
    changedFileShape,
    pullRequestShape,
    type ChangedFile,
} from 'forge-adapter';
import {type LoadCodeOwners} from '../config/config-shapes.js';
import {ManualReviewError} from '../errors/manual-review.error.js';
import {findOwnedFiles} from './find-owned-files.js';

const codeOwnersBody = [
    '<!-- code owners start -->',
    '## Code Owners',
    '<details>',
    '<summary>@Reviewer Owned files</summary>',
    '',
    '- [src/owned.ts](https://example.com/owned)',
    '- [src/old-name.ts](https://example.com/old)',
    '</details>',
    '<details>',
    '<summary>@someone-else Owned files</summary>',
    '',
    '- [src/other.ts](https://example.com/other)',
    '</details>',
    '<!-- code owners end -->',
].join('\n');

const changedFiles: ChangedFile[] = [
    {
        ...changedFileShape.default,
        path: 'src/owned.ts',
        status: ChangedFileStatus.Modified,
    },
    {
        ...changedFileShape.default,
        path: 'src/other.ts',
        status: ChangedFileStatus.Modified,
    },
    {
        ...changedFileShape.default,
        path: 'src/new-name.ts',
        previousPath: 'src/old-name.ts',
        status: ChangedFileStatus.Renamed,
    },
];

async function findWith({
    body = '',
    loadCodeOwners,
    reviewerName = 'reviewer',
}: Readonly<{
    body?: string | undefined;
    loadCodeOwners?: LoadCodeOwners | undefined;
    reviewerName?: string | undefined;
}>) {
    return await findOwnedFiles({
        loadCodeOwners,
        repoDir: '/repo',
        pullRequest: {
            ...pullRequestShape.default,
            body,
        },
        changedFiles,
        reviewerName,
    });
}

describe(findOwnedFiles.name, () => {
    it('reads the description block, ignoring username case, with both sides of an owned rename', async () => {
        assert.deepEquals(
            await findWith({
                body: codeOwnersBody,
            }),
            [
                'src/owned.ts',
                'src/old-name.ts',
                'src/new-name.ts',
            ],
        );
    });

    it('owns everything without a block, or without an entry for the reviewer', async () => {
        assert.deepEquals(
            [
                await findWith({}),
                await findWith({
                    body: codeOwnersBody,
                    reviewerName: 'author',
                }),
            ],
            [
                undefined,
                undefined,
            ],
        );
    });

    it('uses an async loadCodeOwners in place of the description', async () => {
        assert.deepEquals(
            await findWith({
                body: codeOwnersBody,
                async loadCodeOwners({changedFiles}) {
                    return await Promise.resolve({
                        reviewer: changedFiles.filter((path) => path.includes('other')),
                    });
                },
            }),
            [
                'src/other.ts',
            ],
        );
    });

    it('owns everything when the reviewer owns no file', async () => {
        assert.isUndefined(
            await findWith({
                loadCodeOwners() {
                    return {
                        reviewer: [],
                    };
                },
            }),
        );
    });

    it('rejects a loadCodeOwners that returns the wrong shape', async () => {
        await assert.throws(
            findWith({
                loadCodeOwners: (() => {
                    return {
                        reviewer: 'src/owned.ts',
                    };
                }) satisfies () => unknown as unknown as LoadCodeOwners,
            }),
            {
                matchConstructor: ManualReviewError,
            },
        );
    });
});
