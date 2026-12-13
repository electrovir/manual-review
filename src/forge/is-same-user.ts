/**
 * Whether two forge usernames are the same user. Usernames compare case-insensitively, and an
 * undefined `left` (an unknown user) is never the same user.
 *
 * @category Internal
 */
export function isSameUser(left: string | undefined, right: string) {
    return left?.toLowerCase() === right.toLowerCase();
}
