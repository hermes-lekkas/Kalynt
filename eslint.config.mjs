import js from '@eslint/js'
import tsParser from '@typescript-eslint/parser'
import tsPlugin from '@typescript-eslint/eslint-plugin'
import reactHooks from 'eslint-plugin-react-hooks'
import security from 'eslint-plugin-security'

export default [
    {
        ignores: [
            '**/node_modules/**',
            '**/dist/**',
            '**/dist-electron/**',
            '**/release/**',
            '**/build/**',
            '**/bin/**',
            '**/target/**',
            '.claude/**'
        ]
    },
    {
        files: ['**/*.ts', '**/*.tsx'],
        ...js.configs.recommended,
        languageOptions: {
            parser: tsParser,
            ecmaVersion: 'latest',
            sourceType: 'module',
            parserOptions: {
                ecmaFeatures: { jsx: true }
            }
        },
        plugins: {
            '@typescript-eslint': tsPlugin,
            'react-hooks': reactHooks,
            security
        },
        rules: {
            ...js.configs.recommended.rules,
            // TypeScript checks type/global declarations; @typescript-eslint/no-unused-vars enforces unused symbols.
            'no-undef': 'off',
            'no-unused-vars': 'off',
            '@typescript-eslint/no-unused-vars': ['error', {
                argsIgnorePattern: '^_',
                varsIgnorePattern: '^_',
                caughtErrors: 'none'
            }],
            'no-empty': ['error', { allowEmptyCatch: true }],
            // New in ESLint 10 js.configs.recommended; disabled to preserve existing error-handling patterns.
            'preserve-caught-error': 'off',
            'no-useless-assignment': 'off',
            'react-hooks/rules-of-hooks': 'error',
            'react-hooks/exhaustive-deps': 'warn',
            'security/detect-unsafe-regex': 'warn'
        }
    }
]
