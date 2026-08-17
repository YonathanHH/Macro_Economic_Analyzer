'use strict';

const js = require('@eslint/js');
const globals = require('globals');
const prettier = require('eslint-config-prettier');

/** Shared rules, applied to server and browser code alike. */
const rules = {
  'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
  'no-console': 'off',
  eqeqeq: ['error', 'smart'],
  'prefer-const': 'error',
  'no-var': 'error',
  'object-shorthand': 'error',
  'no-return-await': 'error',
  'require-atomic-updates': 'off',
};

/**
 * Code that runs in the browser rather than in Node. Listed separately so it
 * gets browser globals and, more importantly, does NOT get Node globals: a
 * stray `process` or `require` in a served asset should fail lint, not ship.
 */
const BROWSER_FILES = ['src/web/public/**/*.js'];

module.exports = [
  {
    ignores: ['node_modules/**', 'coverage/**'],
  },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    ignores: BROWSER_FILES,
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
      },
    },
    rules,
  },
  {
    files: BROWSER_FILES,
    languageOptions: {
      ecmaVersion: 2023,
      // Served as a plain <script>, not a module and not CommonJS.
      sourceType: 'script',
      globals: {
        ...globals.browser,
      },
    },
    rules,
  },
  {
    files: ['test/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  prettier,
];
