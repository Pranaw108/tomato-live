import { cpSync } from 'node:fs';
cpSync('src/schema.sql', 'dist/schema.sql');
