import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import babelParser from '@babel/eslint-parser';
import js from '@eslint/js';

export default defineConfig([globalIgnores(['**/*.d.ts', 'dist']), js.configs.recommended, {
    languageOptions: {
        globals: { ...globals.node, ...globals.jest },
        parser: babelParser
    },
    rules: {
        'no-console': 'off',
        'no-var': ['error'],
        quotes: ['error', 'single', { avoidEscape: true }]
    }
}]);
