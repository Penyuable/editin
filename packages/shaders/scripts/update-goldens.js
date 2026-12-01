// Rewrites goldens/ from the CPU reference (see test/goldens.test.ts).
process.env.UPDATE_GOLDENS = '1';
require('jest').run(['--testPathPatterns', 'goldens']);
