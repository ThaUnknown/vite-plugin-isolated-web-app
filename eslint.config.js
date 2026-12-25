import config from 'eslint-config-standard-universal'
import globals from 'globals'

export default [
  ...config({ ...globals.node, ...globals.browser }),
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ['eslint.config.js'] },
        tsconfigRootDir: import.meta.dirname
      }
    }
  },
  {
    ignores: ['dist-demo/', '.vitest/', 'test/public/']
  }
]
