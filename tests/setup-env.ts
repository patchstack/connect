// Runs before every test file. No test reaches the Patchstack API through the build-time advisory lookup
// by accident: the lookup is off, and no site credential comes in from the shell that runs the suite. A
// test that exercises the lookup sets both itself.
process.env.PATCHSTACK_PROBES_ADVISORY_LOOKUP = '0';
delete process.env.PATCHSTACK_API_KEY;
delete process.env.PATCHSTACK_PULSE_AUTH;
