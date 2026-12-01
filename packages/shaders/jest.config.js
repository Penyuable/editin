/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      { tsconfig: { module: 'Node16', moduleResolution: 'Node16', esModuleInterop: true, resolveJsonModule: true, isolatedModules: true, strict: true, types: ['jest', 'node'] } },
    ],
  },
  testMatch: ['<rootDir>/test/**/*.test.ts'],
};
