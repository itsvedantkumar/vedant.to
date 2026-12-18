'use client';
import { makePage } from '@keystatic/next/ui/app';
import config from '../../../keystatic.config';

/** The Keystatic editor UI; page.tsx renders it only after the session check. */
export const KeystaticApp = makePage(config);
