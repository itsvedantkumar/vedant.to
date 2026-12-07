'use client';

// One boundary for every public page. It renders inside app/(site)/layout.tsx,
// so the nav and page background stay; app/error.tsx covers /keystatic and /auth.
export { default } from '../error';
