import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  globalIgnores([".next/**", "out/**", "build/**", "next-env.d.ts", "tunnel/**/dist/**", "src/generated/**", "examples/**", "tests/fidelity/apps/**", "extensions/*/dist/**", "extensions/*/node_modules/**", "extensions/*/.vscode-test/**", ".vscode-test/**"]),
]);

export default eslintConfig;
