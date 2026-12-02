import { fileURLToPath } from 'node:url';

export const BUNDLED_WORKFLOWS_DIR = fileURLToPath(new URL('../../workflows', import.meta.url));
