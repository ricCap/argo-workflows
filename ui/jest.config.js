module.exports = {
  preset: "ts-jest",
  testEnvironment: "jsdom",
  // Playwright specs under e2e/ are run by `yarn e2e`, not Jest.
  testPathIgnorePatterns: ["<rootDir>/node_modules/", "<rootDir>/e2e/"],
  setupFilesAfterEnv: ["<rootDir>/setupTests.ts"],
  // with --coverage, count every source file, not only the ones a test imports
  collectCoverageFrom: ["src/**/*.{ts,tsx}", "!src/**/*.test.{ts,tsx}", "!src/**/*.d.ts"],
  transformIgnorePatterns: [
    "node_modules/(?!(argo-ui)/)"
  ],
  moduleNameMapper: {
    "\\.(css|scss)$": "<rootDir>/__mocks__/styleMock.js",
    '^react-markdown$': '<rootDir>/__mocks__/react-markdown.js',
    '^remark-breaks$': '<rootDir>/__mocks__/remark-breaks.js',
    '^remark-gfm$': '<rootDir>/__mocks__/remark-gfm.js',
    // Jest ignores the "browser" field in package.json, so without this it loads
    // superagent's Node.js build, which the UI never ships. Use the browser build
    // that webpack bundles instead.
    '^superagent$': '<rootDir>/node_modules/superagent/lib/client.js',
  },
};
