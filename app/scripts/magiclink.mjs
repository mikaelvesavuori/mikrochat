import { getUrlParams } from './url.mjs';
import { verifyToken } from './auth.mjs';

/**
 * @description Checks if the current URL looks to be a magic link URL,
 * carrying the token and email parameters it should have.
 */
export function isMagicLinkUrl() {
  const { emailParam, tokenParam } = getUrlParams();
  return emailParam && tokenParam;
}

/**
 * @description Checks if the magic link is valid and sets the
 * tokens in localStorage if it is valid.
 */
export async function verifyMagicLink() {
  try {
    const { emailParam, tokenParam } = getUrlParams();
    if (!emailParam || !tokenParam) return false;
    const response = await verifyToken({
      email: emailParam,
      token: tokenParam
    });

    // verifyToken persists the tokens; treat a falsy or incomplete response as failure
    return Boolean(response && response.accessToken);
  } catch (error) {
    console.log('Magic link verification error:', error);
    return false;
  }
}
