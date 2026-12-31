module.exports = {
  moduleFileExtensions: ["ts", "js"],
  transform: {
    "^.+\\.(ts|tsx)$": [
      "@swc/jest",
      {
        jsc: {
          target: "es2020",
        },
      },
    ],
    // light-my-request 6.8 requires cookie 2, which ships ESM-only; the suite
    // runs as CommonJS, so that one package is transpiled instead of required.
    "^.+\\.js$": [
      "@swc/jest",
      {
        jsc: {
          target: "es2020",
        },
      },
    ],
  },
  transformIgnorePatterns: ["/node_modules/(?!(cookie)/)"],
  coverageProvider: "v8",
  collectCoverageFrom: ["src/**/*.ts", "!src/**/*.d.ts"],
  coverageThreshold: {
    global: { statements: 90, branches: 85, functions: 90, lines: 90 },
    "./src/sources/": { statements: 85, branches: 80, functions: 85, lines: 85 },
    "./src/App.ts": { statements: 90, branches: 80, functions: 95, lines: 90 },
  },
  testMatch: ["/**/src/**/*.spec.(ts|js)"],
  testEnvironment: "node",
  setupFilesAfterEnv: ["<rootDir>/jest.setup.ts"],
};
