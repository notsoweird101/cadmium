import { writeFileSync } from 'node:fs';
import { validatePublic } from './config.mjs';

try {
  // This manifest deliberately contains PUBLIC settings only. No secret is
  // required for `next build`; the service-role credential is runtime-only.
  if (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.DATABASE_URL || process.env.GOOGLE_CLIENT_SECRET) {
    throw new Error('Do not supply private runtime credentials to the Docker build.');
  }
  writeFileSync('docker-public-config.json', JSON.stringify(validatePublic(process.env)));
} catch (error) {
  console.error(`CADmium image configuration: ${error.message}`);
  process.exit(1);
}
