import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";
import eslintPluginPrettier from "eslint-plugin-prettier";

const tokenStateImports = {
  name: "../utils/auth.js",
  importNames: ["loadTokens", "isTokenExpired"],
  message: "Use getValidAccessToken() so an expired token refreshes.",
};

// Setup and remove code may read files with `fs`, and nothing else: every other
// import (a write, a default or namespace import, a stream, `open`, `chmod`)
// is reported, so a new one has to be looked at before it is allowed.
const fileReadNames = ["access", "lstat", "readFile", "readdir", "readlink", "realpath", "stat"];
const rawFileChangeImports = ["fs/promises", "node:fs/promises", "fs", "node:fs"].map((name) => ({
  name,
  allowImportNames: name.endsWith("promises")
    ? fileReadNames
    : [...fileReadNames, ...fileReadNames.map((fn) => `${fn}Sync`), "existsSync", "constants"],
  message:
    "Only read with fs here. Use writeChecked() or removeChecked() from utils/checked-path.js with a path from AgentTarget.checked().",
}));

export default defineConfig(
  {
    // Base ESLint configuration
    ignores: ["node_modules/**", "build/**", "dist/**", ".git/**", ".github/**", "tsup.config.ts", "vitest.config.ts"],
  },
  {
    files: ["**/*.ts", "**/*.tsx"],
    languageOptions: {
      ecmaVersion: 2020,
      sourceType: "module",
      parser: tseslint.parser,
      parserOptions: {
        project: "./tsconfig.json",
        tsconfigRootDir: import.meta.dirname,
      },
      globals: {
        // Add Node.js globals
        process: "readonly",
        require: "readonly",
        module: "writable",
        console: "readonly",
      },
    },
    // Settings for all files
    linterOptions: {
      reportUnusedDisableDirectives: true,
    },
    plugins: {
      "@typescript-eslint": tseslint.plugin,
      prettier: eslintPluginPrettier,
    },
    rules: {
      // TypeScript recommended rules
      ...tseslint.configs.recommended.rules,
      // TypeScript rules
      "@typescript-eslint/explicit-module-boundary-types": "off",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      "@typescript-eslint/no-explicit-any": "warn",
      // Prettier integration
      "prettier/prettier": "error",
    },
  },
  {
    // Commands must not hand-roll the "load tokens, check expiry" dance: it
    // skips the refresh and silently degrades to an anonymous request.
    files: ["src/commands/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", { paths: [tokenStateImports] }],
    },
  },
  {
    // Setup and remove change files only through utils/checked-path.ts, whose
    // functions take a path from `AgentTarget.checked()`. A raw `fs` write here
    // would skip the project check that `--project` relies on.
    files: ["src/setup/**/*.ts", "src/utils/installer.ts"],
    rules: {
      "no-restricted-imports": ["error", { paths: rawFileChangeImports }],
    },
  },
  {
    files: ["src/commands/setup.ts", "src/commands/remove.ts"],
    rules: {
      "no-restricted-imports": ["error", { paths: [tokenStateImports, ...rawFileChangeImports] }],
    },
  }
);
