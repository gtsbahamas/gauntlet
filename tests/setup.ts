/**
 * Hermetic tests.
 *
 * Telemetry is off by default, but "off by default" is a property of a fresh
 * machine, not of the machine running these tests. If the developer running the
 * suite has opted in, every `review()` in every test would fire a real beacon at
 * a real endpoint. Pinning the environment kill switch here means the only tests
 * that exercise the enabled path are the ones that ask for it explicitly, with
 * their own state directory and their own fake fetch.
 */
process.env['GAUNTLET_TELEMETRY'] = '0';
delete process.env['GAUNTLET_TELEMETRY_ENDPOINT'];
