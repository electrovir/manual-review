import {extractErrorMessage, type SelectFrom} from '@augment-vir/common';
import {ReviewState, type GitForge} from 'forge-adapter';
import {isSameUser} from '../forge/is-same-user.js';

/**
 * The reviewer's earlier "request changes" reviews on a PR, so a re-review starts from what was
 * asked last time. A dismissed review isn't listed: forges report it as dismissed whatever its
 * verdict was.
 *
 * @category Internal
 */
export type PreviousChangeRequests =
    | {
          reviewUrls: string[];
          lookupError?: undefined;
      }
    | {
          reviewUrls?: undefined;
          /** The lookup is informational, so its failure is reported and never fails the review. */
          lookupError: string;
      };

/**
 * Looks up the reviewer's earlier change requests on a PR, oldest first.
 *
 * @category Internal
 */
export async function findPreviousChangeRequests({
    forge,
    pullRequestNumber,
    reviewerName,
}: Readonly<{
    forge: Readonly<SelectFrom<GitForge, {listReviews: true}>>;
    pullRequestNumber: number;
    reviewerName: string;
}>): Promise<PreviousChangeRequests> {
    try {
        const {items} = await forge.listReviews({
            pullRequestNumber,
        });
        return {
            reviewUrls: items
                .filter((review) => {
                    return (
                        review.state === ReviewState.ChangesRequested &&
                        isSameUser(review.author?.username, reviewerName)
                    );
                })
                .map((review) => review.url),
        };
    } catch (error) {
        return {
            lookupError: extractErrorMessage(error),
        };
    }
}
