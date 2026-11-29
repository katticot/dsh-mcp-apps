import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // `.claude/worktrees/**` holds stale copies of this suite from an agent
    // worktree; collecting it ran ~18 spec files twice and inflated the count.
    exclude: [...configDefaults.exclude, 'tests/client-bundle.spec.ts', '.claude/**'],
  },
})
