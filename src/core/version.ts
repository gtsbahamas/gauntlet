/**
 * The single place the version number lives inside `src/`.
 *
 * It used to be typed twice — once in `package.json`, once as a string literal
 * in `cli.ts` — which meant `gauntlet --version` kept reporting whatever the
 * version was on the day someone wrote that line. A test asserts this constant
 * and `package.json` agree, so the drift cannot come back quietly.
 */
export const VERSION = '0.2.1';
