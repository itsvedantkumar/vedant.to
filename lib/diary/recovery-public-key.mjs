// Public half of the diary recovery key, written by scripts/diary-keygen.mjs.
// The private half lives only in the owner's secret store (docs/diary.md).
// kid lI7aQqNPpgWC80l_
export const RECOVERY_PUBLIC_KEY = {
  kty: 'EC',
  crv: 'P-256',
  x: 'BxCQu2zJ4LYL97RdeQ1qdB6Mnp-usyySNCtpASlwn8c',
  y: 'JauPmNuJFl6xosd3CrmtGsly0fJZ2nkyGIk1HNjF9aI',
};
