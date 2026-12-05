// @ts-check

/** @typedef {'avif' | 'png'} Format */
/** @typedef {'discord' | 'slack' | 'twitch'} TargetId */
/**
 * @typedef {{
 *   label: string,
 *   platform: string,
 *   size: number,
 *   formats: Format[],
 *   limit: number,
 *   limitText: string,
 *   lower: boolean,
 *   disallowed: RegExp,
 *   replacement: string,
 * }} Target
 */

/** @type {Record<TargetId, Target>} */
export const TARGETS = {
  discord: {
    label: 'Discord emoji',
    platform: 'Discord',
    size: 128,
    formats: ['png', 'avif'],
    limit: 256 * 1024,
    limitText: '256 KiB',
    lower: false,
    disallowed: /[^A-Za-z0-9_]+/g,
    replacement: '_',
  },
  slack: {
    label: 'Slack emoji',
    platform: 'Slack',
    size: 128,
    formats: ['png'],
    limit: 128_000,
    limitText: '128 KB',
    lower: true,
    disallowed: /[^a-z0-9_-]+/g,
    replacement: '_',
  },
  twitch: {
    label: 'Twitch emote',
    platform: 'Twitch',
    size: 112,
    formats: ['png'],
    limit: 1_000_000,
    limitText: '1 MB',
    lower: false,
    disallowed: /[^A-Za-z0-9]+/g,
    replacement: '',
  },
};

/**
 * The character conversion applied as the user types: lowercase where required, and replace
 * (or remove) each run of disallowed characters. Slack lowercases first so that capitals are
 * kept as letters.
 * @param {string} raw
 * @param {TargetId} target
 */
export function convertName(raw, target) {
  const t = TARGETS[target];
  return (t.lower ? raw.toLowerCase() : raw).replace(t.disallowed, t.replacement);
}

/**
 * The full sanitiser, for a finished name.
 * @param {string} raw
 * @param {TargetId} target
 */
export function sanitizeName(raw, target) {
  const name = convertName(raw, target).replace(/^_+|_+$/g, '');
  return (name.length < 2 ? 'emoji' : name).slice(0, 32);
}

/**
 * @param {string} filename
 * @param {TargetId} target
 */
export function nameFromFile(filename, target) {
  return sanitizeName(filename.replace(/\.[^.]*$/, ''), target);
}
