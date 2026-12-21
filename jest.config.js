// Jest via next/jest (SWC transform, tsconfig paths). Node environment by default;
// component tests can opt into jsdom with a `@jest-environment jsdom` docblock.
const nextJest = require('next/jest');

const createJestConfig = nextJest({ dir: './' });

module.exports = createJestConfig({
  testEnvironment: 'node',
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    // 'server-only' throws outside a React Server bundle; it is a no-op in tests.
    '^server-only$': '<rootDir>/src/lib/ai-visibility/__tests__/stubs/empty.js',
  },
  testPathIgnorePatterns: ['/node_modules/', '/.next/', '/cypress/', '/__tests__/stubs/', '/__tests__/helpers/'],
});
