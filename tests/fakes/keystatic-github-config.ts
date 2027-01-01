// Stands in for keystatic.config.ts where Keystatic's own route handler runs:
// GitHub storage, as in production, and no collections.
const config = {
  storage: { kind: 'github', repo: { owner: 'owner', name: 'repo' } },
};
export default config;
